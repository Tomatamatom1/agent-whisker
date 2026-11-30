// The library's catalog: store.catalog lists the visible documents (paged in (scope, docId) order) or counts them by
// kind and folder, store.libraryOverview gives the counts the MCP server's instructions show, and
// store.setDocumentDeleted takes a document out of catalog and search or puts it back (doc.delete, doc.restore).
// Reading a document's text is library-read.ts's; the argument checks and the folder and title rules every library
// read shares are library-filters.ts's.
// A list or count is one state read and opens no blob: a listed size is the one the version declared. The overview
// reads state.db as it stands, without the projection's catch-up, so it never waits for the projector's write lock.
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

/** Set a visible document's deletion flag without changing its version, blobs, or source file. */
export type SetDocumentDeletedInput = {
  scope: string;
  docId: string;
  maxTier: Tier;
  deleted: boolean;
  actor: string;
  entry: string;
};

/** Whether an event was actually appended; setting the same state again appends nothing. */
export type SetDocumentDeletedResult = Pick<SetDocumentDeletedInput, "scope" | "docId" | "deleted"> & {
  changed: boolean;
};

const DOCUMENT_DELETE_FIELDS = new Set(["scope", "docId", "maxTier", "deleted", "actor", "entry"]);

/**
 * Check visibility and state in one write transaction, then append deletion or restoration at the document's original tier.
 * Throws NoSuchDocument if invisible, InvalidArgument for bad arguments; propagates write-lock contention and other write
 * errors normally. Does not change source files or blobs.
 */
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

/**
 * catalog limit: at least 1, default 50. There is no maximum: the limit only bounds how much one call returns, and
 * the caller decides how much its task needs; the default stays small.
 */
const CATALOG_DEFAULT_LIMIT = 50;

/** Arguments to store.catalog. */
export type CatalogQuery = {
  /** Visible scopes: 1 through 8 valid scopes, without duplicates. Input order does not affect results, which are sorted by scope. */
  scopes: readonly string[];
  /** View to query: only documents at or below this tier are visible. */
  maxTier: Tier;
  /** Optional: 1 through 4 distinct document kinds (note, paper, web, skill); list only these kinds. */
  docKinds?: readonly DocKind[];
  /** Maximum entries per call: integer of at least 1, default 50, no maximum. */
  limit?: number;
  /** Pass next from the previous result unchanged to continue after that position. Format: `<scope> <docId>` with one space. */
  after?: string;
  /**
   * Title substring: contained literally (ASCII case-insensitive) or, for a query with two or more letters or digits,
   * in normalizeTitle form; does not search document bodies.
   */
  title?: string;
  /**
   * Only documents whose source lies under this folder, at any depth. Given as countBy folder prints it (relative to
   * home, or to a project's root for project documents; absolute outside home) or with the leading `~/` the
   * instructions' map puts before user-scope folders; trailing slashes are ignored. With countBy folder or both, the
   * folder groups are one level below it.
   */
  folder?: string;
  /**
   * Grouped counts without pagination: limit and after are then ignored (CatalogResult.ignored). kind fills byKind,
   * folder byFolder, and both fills the two from one read. A folder group is the first two components of the source's folder; with folder, that
   * folder and one more component, or the folder itself for a document directly in it, so every group is a folder to
   * pass back as folder.
   */
  countBy?: "kind" | "folder" | "both";
  /**
   * Optional: true lists (or counts) the hidden documents instead, those doc.delete took out of catalog and search,
   * in the same view and order; false or omitted lists the visible ones. The CLI's `catalog --removed`; MCP never
   * passes it.
   */
  removed?: boolean;
};

/** One catalog entry. */
type CatalogEntry = {
  /** Document ID, `d<tier letter>_…`. */
  docId: string;
  /** Document scope. */
  scope: string;
  /** The document's own tier (in its ID), not the view's maxTier. */
  tier: Tier;
  /** note, paper, web, or skill. */
  docKind: DocKind;
  /** Title. */
  title: string;
  /** Canonical source identity. */
  source: string;
  /** Current version as 64 lowercase hex characters, or null if no version exists yet. */
  version: string | null;
  /** Current version's extracted-text byte count (versions.bytes; see catalogRows), or 0 if no version exists yet. */
  bytes: number;
};

/**
 * Catalog result: total ignores pagination; count mode leaves documents empty and supplies the groups countBy asked for.
 * ignored, present only in count mode and only when limit or after was given, names them in that order.
 */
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

/** checkCatalogQuery result: defaults filled, after split into two parts (null if omitted), folder in stored form. */
type CheckedCatalogQuery = {
  scopes: string[];
  maxTier: Tier;
  docKinds: DocKind[] | undefined;
  limit: number;
  after: { scope: string; docId: string } | null;
  title: string | undefined;
  folder: string | undefined;
  countBy: "kind" | "folder" | "both" | undefined;
  /** Whether hidden documents are listed instead of visible ones. */
  removed: boolean;
  /** Fields given but not used: limit and after, in that order, when countBy is given. */
  ignored: string[];
};

/**
 * The handle's store.catalog(query).
 *
 * Validate arguments, catch up the projection, then in one state read query undeleted documents in scopes within the maxTier view
 * (catalogRows), sorted by (scope, doc_id). Read limit + 1 rows after the cursor: the extra row signals more results;
 * next is the limit-th row's `<scope> <docId>`. The view filters tiers: it contains only documents at or below maxTier.
 * With countBy, count all matching documents instead (catalogCounts).
 *
 * Parameters: ctx comes from StoreHandle.run; query is CatalogQuery.
 * Returns CatalogResult with at most limit entries. Paging with next never skips or repeats a document that stays
 * visible throughout, because the cursor is a position in (scope, doc_id) order, not an offset.
 * Throws InvalidArgument for invalid arguments; Busy if catalog times out waiting for state.db locks.
 * Side effects: catches up state.db as usual; writes nothing else and never the journal.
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

/**
 * Validate catalog arguments and return a copy with defaults filled.
 * Throws InvalidArgument for non-plain objects, extra fields, invalid scopes/docKinds (checkScopes/checkDocKinds), invalid maxTier,
 * limit not an integer of at least 1, after not a string of exactly two parts, scope and document ID, separated by one space
 * (each validated against the identifier rules), or an invalid folder (checkFolder). Each is checked on its own; with
 * countBy, a valid limit and after are then recorded in ignored.
 * after's scope need not be in scopes: it is only a position in (scope, docId) byte order from which listing continues.
 */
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
 * Group-count all matching documents: one SQL query for each grouping countBy asks for, both in the caller's state
 * transaction, so the two maps of both count the same rows. Kind groups list every kind, zero or not. Without
 * query.folder, folders follow overview rules: remove the file name, take the first two components. With it,
 * catalogFilter keeps only sources that start with `<folder>/`, and the group is `<folder>/<next component>`, or the
 * folder itself when the rest of the source holds no further `/` (a document directly in the folder). SQLite's length
 * and substr both count characters, so the offsets agree. Reads only the current transaction.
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
  // On a Windows store the folder of a source in drive or share form is worked out by sourceFolder (FOLDER_SQL).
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

/** The SQL function that gives a source its overview folder (sourceFolder) on a Windows store. */
const FOLDER_SQL = "agent_whisker_folder";

/**
 * Filters shared by catalog lists and counts, excluding cursors; parameters use bound values only. Pure function. A
 * title matches when it contains the query literally, ASCII case-insensitive, or when the query's normalizeTitle form
 * has at least two characters and the title's form (TITLE_KEY_SQL) contains it. The second arm finds "Orchard
 * Handbook" in a PDF titled by its file stem orchard-handbook, which lower() alone misses (it folds ASCII only and keeps
 * separators). A one-character form is left to the literal arm: C++ and C# normalise to c, which would match nearly
 * every title. A folder matches by folderCondition, the rule search shares.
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
 * Query undeleted documents in scopes within the maxTier view, with current-version bytes, in ascending (scope, doc_id) order;
 * take limit + 1 rows after the cursor.
 *
 * SQL (all parameters are bound; only the placeholder count is interpolated):
 *   SELECT d.doc_id, d.scope, d.tier, d.doc_kind, d.title, d.source, d.current_version, v.bytes
 *     FROM documents d
 *     LEFT JOIN versions v ON v.max_tier = d.max_tier AND v.scope = d.scope AND v.doc_id = d.doc_id
 *                         AND v.version = d.current_version
 *    WHERE d.max_tier = ? AND d.deleted = 0 AND d.scope IN (…)
 *      [AND d.doc_kind IN (…)]               -- only when docKinds is supplied
 *      [AND substr(d.source, 1, length(?)) = ?]  -- only when folder is supplied: the source starts with `<folder>/`
 *      [AND (title match)]                   -- only when title is supplied (catalogFilter)
 *      [AND (d.scope, d.doc_id) > (?, ?)]    -- only when after is supplied; row-value order matches ORDER BY
 *    ORDER BY d.scope, d.doc_id
 *    LIMIT ?
 * SQLite BINARY order (UTF-8 byte order for TEXT) matches the (max_tier, scope, doc_id) primary key and uses its index;
 * scopes and document IDs are ASCII. LEFT JOIN keeps documents with no versions: NULL current_version matches no version row,
 * so version is null and bytes defaults to 0.
 * Use versions.bytes, the extracted-text size declared in the doc.version payload (the actual size for local ingestion; see ingest-file.ts).
 * Do not verify against blobs: that would read the entire text for every listed entry.
 *
 * db is state.db inside the projector transaction. Read-only; throws no StoreError.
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
  // Count all matches in the same snapshot before applying the cursor, preserving total even on empty pages.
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
 * Library overview: total documents across user and registered projects, user count, counts by document kind (every
 * kind present, zero included, the same shape as catalog's count_by kind), and counts of user-scope documents by
 * source folder (count descending, folder name for ties). Folders leave project documents out: a user-scope label is
 * relative to home (absolute outside it), a project's to that project's root, so one name such as `docs` summed over
 * both would name no single place on disk.
 */
export type LibraryOverview = {
  documents: number;
  userDocuments: number;
  byKind: Record<DocKind, number>;
  folders: { folder: string; documents: number }[];
};

/**
 * The handle's store.libraryOverview: count documents MCP can see, undeleted and with a current version, in the personal view
 * (tier at or below personal), scoped to user or still-registered projects, excluding private agent scopes.
 * Do not restrict to the current project: this map helps agents decide whether searching is worthwhile, not define search scope.
 * A folder is the first two source-path components after removing the filename (`Documents/library/a.pdf` → `Documents/library`);
 * top-level files use an empty string; only user-scope rows are counted into folders. Kinds and folders are counted from
 * the same rows in the same pass, so the map costs no second query; catalog's own count_by kind path cannot be reused
 * here because it catches up the projection first.
 *
 * Read existing state.db rows directly instead of catching up the projector: MCP initialize computes this each session and must not wait
 * for the projector write lock (up to 5 seconds). The background service catches up state.db each round, so this is at most one round behind;
 * a rough map tolerates slight staleness.
 * Read-only: opens a state.db read transaction. Throws StoreTooNew when a newer agent-whisker has rebuilt state.db since
 * this handle opened it, Busy/Corrupt (SQLite errors unchanged; the caller treats failure as no map).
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
