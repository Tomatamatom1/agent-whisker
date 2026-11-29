// Projects library events into document metadata, versions, locations, labels and deletion state, and serves state
// queries. Updates only the current scope and tier view, in seq order. A label depends on this store's device id.
import type { DatabaseSync } from "node:sqlite";
import { checkSource } from "../extract.ts";
import { checkDeviceId, fitsStringRules, isDocId, type Tier, tierOfId } from "../ids.ts";
import type { ReduceResult, Reducer, ReducerView, ReplayEvent } from "../replay.ts";
import { isPlainObject } from "../validation.ts";

/** Supported document kinds in a doc.put payload. */
export const DOC_KINDS = ["note", "paper", "web", "skill"] as const;
/** A document kind. */
export type DocKind = (typeof DOC_KINDS)[number];

const KINDS: ReadonlySet<string> = new Set([
  "doc.put",
  "doc.locate",
  "doc.unlocate",
  "doc.version",
  "doc.meta",
  "doc.delete",
  "doc.restore",
]);

/** Version and blob hash format: 64 lowercase hex characters. */
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Reduce library events within the current view. On the first valid event for a document,
 * initialize its tier from its ID, use an empty label (the source column) and title, note kind, empty metadata,
 * no current version, and deleted = 0. Then apply the event:
 *
 * - doc.put sets kind and title.
 * - doc.locate opens a locations row for this event (its seq), even when the location already has an open row; the
 *   row also holds the path's fold (foldPath), which ingest uses to find another spelling of a path.
 * - doc.unlocate closes the document's open rows of its location whose opening event's seq is listed in closes.
 * - doc.version inserts the version with the event's seq and time if new, then makes it current.
 * - doc.meta replaces metadata with the given object, without merging.
 * - doc.delete sets deleted; doc.restore clears it.
 *
 * After doc.put, doc.locate and doc.unlocate, the only events that change its inputs, the document's label is
 * recomputed (updateLabel). Reject malformed payloads before any write. Ignore extra keys for forward
 * compatibility. Bump the reducer version when transitions change so state.db is rebuilt.
 */
export const libraryReducer: Reducer = {
  stream: "library",
  version: 5,
  tables: ["documents", "versions", "locations"],
  kinds: KINDS,
  objectId: isDocId,
  apply(view: ReducerView, event: ReplayEvent, payload: Readonly<Record<string, unknown>>): ReduceResult {
    const doc = event.subject;
    switch (event.kind) {
      case "doc.put": {
        const put = readPut(payload);
        if (put === null) return "malformed";
        ensureDocument(view, doc);
        updateDocument(view, doc, "doc_kind = ?, title = ?", put.docKind, put.title);
        updateLabel(view, doc);
        return "applied";
      }
      case "doc.locate": {
        const locate = readLocate(view.scope, payload);
        if (locate === null) return "malformed";
        ensureDocument(view, doc);
        view
          .prepare(
            `INSERT INTO locations(max_tier, scope, doc_id, device, path, path_fold, volume, since_seq, until_seq)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            view.maxTier,
            view.scope,
            doc,
            locate.device,
            locate.path,
            foldPath(locate.path),
            locate.volume,
            event.seq,
          );
        updateLabel(view, doc);
        return "applied";
      }
      case "doc.unlocate": {
        const unlocate = readUnlocate(view.scope, payload);
        if (unlocate === null) return "malformed";
        ensureDocument(view, doc);
        view
          .prepare(
            `UPDATE locations SET until_seq = ?
              WHERE max_tier = ? AND scope = ? AND doc_id = ? AND device = ? AND path = ? AND until_seq IS NULL
                AND since_seq IN (SELECT value FROM json_each(?))`,
          )
          .run(
            event.seq,
            view.maxTier,
            view.scope,
            doc,
            unlocate.device,
            unlocate.path,
            JSON.stringify(unlocate.closes),
          );
        updateLabel(view, doc);
        return "applied";
      }
      case "doc.version": {
        const version = readVersion(payload);
        if (version === null) return "malformed";
        ensureDocument(view, doc);
        view
          .prepare(
            `INSERT INTO versions(max_tier, scope, doc_id, version, source_hash, text_hash, outline_hash, extractor, bytes,
                                  seq, at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(max_tier, scope, doc_id, version) DO NOTHING`,
          )
          .run(
            view.maxTier,
            view.scope,
            doc,
            version.version,
            version.sourceHash,
            version.textHash,
            version.outlineHash,
            version.extractor,
            version.bytes,
            event.seq,
            event.atMs,
          );
        updateDocument(view, doc, "current_version = ?", version.version);
        return "applied";
      }
      case "doc.meta": {
        if (!isPlainObject(payload.meta)) return "malformed";
        ensureDocument(view, doc);
        updateDocument(view, doc, "meta = ?", JSON.stringify(payload.meta));
        return "applied";
      }
      case "doc.delete":
        ensureDocument(view, doc);
        updateDocument(view, doc, "deleted = 1");
        return "applied";
      case "doc.restore":
        ensureDocument(view, doc);
        updateDocument(view, doc, "deleted = 0");
        return "applied";
      default:
        // If kinds and this switch disagree, skip the event as malformed rather than throwing.
        return "malformed";
    }
  },
};

/** Initialize a row for this document if the current view has none. */
function ensureDocument(view: ReducerView, doc: string): void {
  view
    .prepare(
      `INSERT INTO documents(max_tier, scope, doc_id, tier, source, doc_kind, title, meta, current_version, deleted)
       VALUES (?, ?, ?, ?, '', 'note', '', '{}', NULL, 0)
       ON CONFLICT(max_tier, scope, doc_id) DO NOTHING`,
    )
    .run(view.maxTier, view.scope, doc, tierOfId(doc));
}

/**
 * Update a document in this view. assignments is a fixed SQL SET clause; values are
 * its bound parameters. The clause never comes from input.
 */
function updateDocument(view: ReducerView, doc: string, assignments: string, ...values: (string | number)[]): void {
  view
    .prepare(`UPDATE documents SET ${assignments} WHERE max_tier = ? AND scope = ? AND doc_id = ?`)
    .run(...values, view.maxTier, view.scope, doc);
}

/**
 * Recompute doc's label from its locations rows in this view and its title, and store it in documents.source. The
 * label is the first of these that exists: (1) the path of its current location here whose doc.locate came last;
 * (2) the same among its current locations on other devices; (3) the path of its closed location here whose
 * doc.unlocate came last; (4) the same among its other closed locations; (5) its title. "Here" is a device equal to
 * this store's device id (view.device) or "", which every checkout of a project shares. A path loses a leading ~/.
 * The view's own rows decide, so a lower view that cannot see an event can show another label.
 */
function updateLabel(view: ReducerView, doc: string): void {
  const rows = view
    .prepare(
      `SELECT device, path, since_seq, until_seq FROM locations
        WHERE max_tier = ? AND scope = ? AND doc_id = ?`,
    )
    .all(view.maxTier, view.scope, doc);
  let best: { step: number; key: number; path: string } | null = null;
  for (const row of rows) {
    const current = row.until_seq === null;
    const here = row.device === "" || row.device === view.device;
    const step = (current ? 1 : 3) + (here ? 0 : 1);
    const key = Number(current ? row.since_seq : row.until_seq);
    if (best === null || step < best.step || (step === best.step && key > best.key)) {
      best = { step, key, path: String(row.path) };
    }
  }
  if (best === null) updateDocument(view, doc, "source = title");
  else updateDocument(view, doc, "source = ?", best.path.startsWith("~/") ? best.path.slice(2) : best.path);
}

/**
 * A path's fold: Unicode NFC, then lower case (the locale-independent default mapping). Two spellings with one fold
 * may name one file on a case- or normalisation-insensitive file system; only the file system can say whether they
 * do, so the fold selects candidates and decides nothing. Pure.
 */
export function foldPath(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/**
 * Validate a doc.put payload { docKind, title } and return null on failure. docKind must be note, paper, web, or
 * skill. title must be well-formed Unicode because SQLite would replace lone surrogates, changing the title. Other
 * keys are ignored.
 */
function readPut(payload: Readonly<Record<string, unknown>>): { docKind: DocKind; title: string } | null {
  const { docKind, title } = payload;
  if (typeof docKind !== "string" || !(DOC_KINDS as readonly string[]).includes(docKind)) return null;
  if (typeof title !== "string" || !title.isWellFormed()) return null;
  return { docKind: docKind as DocKind, title };
}

/** A location as doc.locate and doc.unlocate carry it. */
type Location = { device: string; path: string };

/**
 * Validate a doc.locate payload { location: { device, path }, volume? } for a document in scope; null when
 * malformed (readLocation's rules, and volume present exactly when device is not "", as a path's form or ~).
 * volume is null for a project location.
 */
function readLocate(
  scope: string,
  payload: Readonly<Record<string, unknown>>,
): (Location & { volume: string | null }) | null {
  const location = readLocation(scope, payload.location);
  if (location === null) return null;
  const { volume } = payload;
  if (location.device === "") return volume === undefined ? { ...location, volume: null } : null;
  if (volume !== "~" && !isDevicePath(volume)) return null;
  return { ...location, volume };
}

/**
 * Validate a doc.unlocate payload { location: { device, path }, closes } for a document in scope; null when
 * malformed (readLocation's rules, and closes a non-empty array of distinct seqs: positive safe integers).
 */
function readUnlocate(
  scope: string,
  payload: Readonly<Record<string, unknown>>,
): (Location & { closes: number[] }) | null {
  const location = readLocation(scope, payload.location);
  if (location === null) return null;
  const { closes } = payload;
  if (!Array.isArray(closes) || closes.length === 0 || new Set(closes).size !== closes.length) return null;
  if (!closes.every((seq) => Number.isSafeInteger(seq) && seq > 0)) return null;
  return { ...location, closes: closes as number[] };
}

/**
 * Validate the location object of a doc.locate or doc.unlocate in scope, ignoring extra keys; null when malformed.
 * In a project scope device is "" and path follows checkSource's rules (relative, / separators, no . or ..
 * segment); ingest writes it in NFC, which replay does not check because a payload from another store is projected
 * as written. Elsewhere device is a device id and path is a device path (isDevicePath).
 */
function readLocation(scope: string, value: unknown): Location | null {
  if (!isPlainObject(value)) return null;
  const { device, path } = value as Record<string, unknown>;
  if (scope.startsWith("project:")) {
    if (device !== "" || !passes(checkSource, path)) return null;
    return { device, path: path as string };
  }
  if (!passes(checkDeviceId, device) || !isDevicePath(path)) return null;
  return { device: device as string, path };
}

/**
 * A path on one device, under the general string rules: `~/` followed by segments that are not empty, `.` or `..`
 * (a path under the home directory), or an absolute path: `/…`, a drive letter with `:` and `\` or `/`, or a UNC
 * path `\\server\share…`. Absolute paths are stored as the system reports them, so nothing else is checked.
 */
function isDevicePath(value: unknown): value is string {
  if (!fitsStringRules(value)) return false;
  if (value.startsWith("~/"))
    return value
      .slice(2)
      .split("/")
      .every((s) => s !== "" && s !== "." && s !== "..");
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/]+\\[^\\/]+/.test(value);
}

/** Whether check accepts value without throwing; for the shared checks that throw InvalidEvent. */
function passes(check: (value: unknown) => unknown, value: unknown): boolean {
  try {
    check(value);
    return true;
  } catch {
    return false;
  }
}

/** The six fields read from a doc.version payload. */
type VersionFields = {
  version: string;
  sourceHash: string;
  textHash: string;
  outlineHash: string;
  extractor: string;
  bytes: number;
};

/**
 * Validate doc.version, returning null for invalid input. The version and three hashes
 * are lowercase hex strings of 64 characters, extractor is a nonempty string under the
 * common string rules, and bytes is a nonnegative safe integer.
 *
 * requires must name the extracted text and outline, and may also name the source in legacy events.
 * Both forms are sorted and deduplicated. Do not recompute the version ID: changing its
 * algorithm must not make older code skip valid events.
 */
function readVersion(payload: Readonly<Record<string, unknown>>): VersionFields | null {
  const { version, sourceHash, textHash, outlineHash, extractor, bytes, requires } = payload;
  if (!isHex64(version) || !isHex64(sourceHash) || !isHex64(textHash) || !isHex64(outlineHash)) return null;
  if (!fitsStringRules(extractor) || extractor === "") return null;
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) return null;
  if (!Array.isArray(requires)) return null;
  const expected = [
    ...new Set(requires.includes(sourceHash) ? [sourceHash, textHash, outlineHash] : [textHash, outlineHash]),
  ].sort();
  if (requires.length !== expected.length) return null;
  if (!expected.every((hash, i) => requires[i] === hash)) return null;
  return { version, sourceHash, textHash, outlineHash, extractor, bytes };
}

function isHex64(value: unknown): value is string {
  return typeof value === "string" && HEX64.test(value);
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/** Arguments to store.state.documents. includeDeleted defaults to false. */
export type DocumentsQuery = { scope: string; maxTier: Tier; includeDeleted?: boolean };

/** Arguments to store.state.document. */
export type DocumentQuery = { scope: string; docId: string; maxTier: Tier };

/** A documents row in one projection view. */
export type DocumentRecord = {
  /** Document ID, d<tier-letter>_…. */
  docId: string;
  /** Scope that owns this document. */
  scope: string;
  /** Tier encoded in the document ID, unchanged across views. This is not maxTier. */
  tier: Tier;
  /**
   * The label: the path of the location chosen by the label's five steps (without a leading ~/), or the title when
   * the document has no location. Computed with this store's device id, so another store can show another label.
   */
  source: string;
  /** Kind from the last doc.put, or note if none has applied. */
  docKind: DocKind;
  /** Title from the last doc.put, or an empty string. */
  title: string;
  /** Metadata from the last doc.meta, or an empty object. */
  meta: Record<string, unknown>;
  /** Version from the last doc.version, as 64 lowercase hex characters, or null. */
  currentVersion: string | null;
  /** True if the last doc.delete or doc.restore event was a deletion. */
  deleted: boolean;
};

/** A version of a document in the versions table. */
type VersionRecord = {
  /** Version ID, as 64 lowercase hex characters. */
  version: string;
  /** Hash of the original file (identity only), followed by the two retained blob hashes. */
  sourceHash: string;
  textHash: string;
  outlineHash: string;
  /** Extractor name, for example markdown@1. */
  extractor: string;
  /** Byte count from the doc.version payload. */
  bytes: number;
  /** seq of the doc.version event that first added this version. */
  seq: number;
  /** Time of that event in milliseconds: when the version entered the library. */
  atMs: number;
};

/** A location row of a document: where its file is or was, from the doc.locate that opened the row. */
type LocationRecord = {
  /** Device id, or "" for a path relative to the project root, which every checkout shares. */
  device: string;
  /** Relative to the project root; under the home directory as ~/…; otherwise absolute. */
  path: string;
  /** The volume root, written like path (~ for the home directory itself), or null for a project path. */
  volume: string | null;
  /** seq of the doc.locate that opened this row. */
  sinceSeq: number;
  /** seq of the doc.unlocate that closed it; null while the location is current. */
  untilSeq: number | null;
};

/**
 * A document with all its versions, sorted by the seq of the event that added each, and all its locations, current
 * and closed, sorted by the seq of their opening event.
 */
export type DocumentDetail = DocumentRecord & { versions: VersionRecord[]; locations: LocationRecord[] };

const DOCUMENT_COLUMNS = "doc_id, scope, tier, source, doc_kind, title, meta, current_version, deleted";

function documentOfRow(row: Record<string, unknown>): DocumentRecord {
  return {
    docId: String(row.doc_id),
    scope: String(row.scope),
    tier: row.tier as Tier,
    source: String(row.source),
    docKind: row.doc_kind as DocKind,
    title: String(row.title),
    meta: JSON.parse(String(row.meta)) as Record<string, unknown>,
    currentVersion: row.current_version === null ? null : String(row.current_version),
    deleted: Number(row.deleted) === 1,
  };
}

/** A document with current rows at one location: its id and the seqs of the doc.locate events that opened them, ascending. */
export type LocationHolder = { docId: string; opened: number[] };

/**
 * The documents of query.scope and query.tier, removed ones included, that have the location { device, path } as a
 * current location, read in the sensitive view, which sees every tier. The first is the one whose earliest open
 * doc.locate there came first; the others follow in id order. Ingest takes the first as its target and closes the
 * location on the others. Read-only in the state.db projection transaction; uses the locations_current index.
 */
export function locationHoldersQuery(
  db: DatabaseSync,
  query: { scope: string; tier: Tier; device: string; path: string },
): LocationHolder[] {
  const rows = db
    .prepare(
      `SELECT doc_id, since_seq FROM locations
        WHERE max_tier = 'sensitive' AND device = ? AND scope = ? AND path = ? AND until_seq IS NULL`,
    )
    .all(query.device, query.scope, query.path);
  const byDoc = new Map<string, number[]>();
  for (const row of rows) {
    const doc = String(row.doc_id);
    if (tierOfId(doc) !== query.tier) continue;
    byDoc.set(doc, [...(byDoc.get(doc) ?? []), Number(row.since_seq)]);
  }
  const holders = [...byDoc].map(([docId, opened]) => ({ docId, opened: opened.sort((a, b) => a - b) }));
  holders.sort((a, b) => (a.opened[0] ?? 0) - (b.opened[0] ?? 0));
  const [first, ...others] = holders;
  others.sort((a, b) => (a.docId < b.docId ? -1 : 1));
  return first === undefined ? [] : [first, ...others];
}

/**
 * A current location of a document: its open rows of one { device, path }, with the volume recorded by the doc.locate
 * that came last (null for a project path), the seqs of the doc.locate events that opened them, ascending, and the
 * first and last of those.
 */
export type CurrentLocation = {
  device: string;
  path: string;
  volume: string | null;
  opened: number[];
  first: number;
  last: number;
};

/**
 * The current locations of doc in scope, read in the sensitive view, in byte order of (device, path) (SQLite compares
 * TEXT by bytes). Ingest checks them, closes the gone ones and picks its target among their documents. Read-only in
 * the state.db projection transaction.
 */
export function currentLocationsQuery(db: DatabaseSync, scope: string, doc: string): CurrentLocation[] {
  const rows = db
    .prepare(
      `SELECT device, path, volume, since_seq FROM locations
        WHERE max_tier = 'sensitive' AND scope = ? AND doc_id = ? AND until_seq IS NULL ORDER BY device, path, since_seq`,
    )
    .all(scope, doc);
  const groups: { device: string; path: string; volume: string | null; opened: number[] }[] = [];
  for (const row of rows) {
    const volume = row.volume === null ? null : String(row.volume);
    const group = groups.at(-1);
    if (group !== undefined && group.device === row.device && group.path === row.path) {
      group.opened.push(Number(row.since_seq));
      group.volume = volume;
    } else groups.push({ device: String(row.device), path: String(row.path), volume, opened: [Number(row.since_seq)] });
  }
  return groups.map(({ device, path, volume, opened }) => ({
    device,
    path,
    volume,
    opened,
    first: opened[0] as number,
    last: opened[opened.length - 1] as number,
  }));
}

/**
 * List documents in query.scope and query.maxTier by docId, omitting deleted
 * documents unless includeDeleted is true. Read-only in the state.db projection
 * transaction. Pass a validated checkDocumentsQuery result.
 */
export function documentsQuery(db: DatabaseSync, query: DocumentsQuery): DocumentRecord[] {
  const onlyLive = query.includeDeleted === true ? "" : " AND deleted = 0";
  return db
    .prepare(`SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE max_tier = ? AND scope = ?${onlyLive} ORDER BY doc_id`)
    .all(query.maxTier, query.scope)
    .map(documentOfRow);
}

/**
 * Return a document with all its versions and locations, including a deleted document with deleted
 * set. Return null if absent, outside the scope, or above maxTier; content reads can
 * raise NoSuchDocument instead. Read-only in the state.db projection transaction.
 * Pass a validated checkDocumentQuery result.
 */
export function documentQuery(db: DatabaseSync, query: DocumentQuery): DocumentDetail | null {
  const row = db
    .prepare(`SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE max_tier = ? AND scope = ? AND doc_id = ?`)
    .get(query.maxTier, query.scope, query.docId);
  if (row === undefined) return null;
  const versions = db
    .prepare(
      `SELECT version, source_hash, text_hash, outline_hash, extractor, bytes, seq, at_ms FROM versions
        WHERE max_tier = ? AND scope = ? AND doc_id = ? ORDER BY seq, version`,
    )
    .all(query.maxTier, query.scope, query.docId)
    .map((v) => ({
      version: String(v.version),
      sourceHash: String(v.source_hash),
      textHash: String(v.text_hash),
      outlineHash: String(v.outline_hash),
      extractor: String(v.extractor),
      bytes: Number(v.bytes),
      seq: Number(v.seq),
      atMs: Number(v.at_ms),
    }));
  const locations = db
    .prepare(
      `SELECT device, path, volume, since_seq, until_seq FROM locations
        WHERE max_tier = ? AND scope = ? AND doc_id = ? ORDER BY since_seq`,
    )
    .all(query.maxTier, query.scope, query.docId)
    .map((l) => ({
      device: String(l.device),
      path: String(l.path),
      volume: l.volume === null ? null : String(l.volume),
      sinceSeq: Number(l.since_seq),
      untilSeq: l.until_seq === null ? null : Number(l.until_seq),
    }));
  return { ...documentOfRow(row), versions, locations };
}
