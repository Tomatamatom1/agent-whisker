// Projects library events into documents, versions and locations. A label depends on this store's device id.
import type { DatabaseSync } from "node:sqlite";
import { checkSource } from "../extract.ts";
import { checkDeviceId, fitsStringRules, isDocId, type Tier, tierOfId } from "../ids.ts";
import type { ReduceResult, Reducer, ReducerView, ReplayEvent } from "../replay.ts";
import { isPlainObject } from "../validation.ts";

export const DOC_KINDS = ["note", "paper", "web", "skill"] as const;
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

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * doc.locate opens a row even when the location already has an open one; doc.unlocate closes only the rows whose
 * opening seqs it lists. Malformed payloads are rejected before any write; extra keys are ignored for forward
 * compatibility. Bump version when transitions change, so state.db is rebuilt.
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

function ensureDocument(view: ReducerView, doc: string): void {
  view
    .prepare(
      `INSERT INTO documents(max_tier, scope, doc_id, tier, source, doc_kind, title, meta, current_version, deleted)
       VALUES (?, ?, ?, ?, '', 'note', '', '{}', NULL, 0)
       ON CONFLICT(max_tier, scope, doc_id) DO NOTHING`,
    )
    .run(view.maxTier, view.scope, doc, tierOfId(doc));
}

/** assignments is interpolated into SQL, so it must never come from input. */
function updateDocument(view: ReducerView, doc: string, assignments: string, ...values: (string | number)[]): void {
  view
    .prepare(`UPDATE documents SET ${assignments} WHERE max_tier = ? AND scope = ? AND doc_id = ?`)
    .run(...values, view.maxTier, view.scope, doc);
}

/**
 * The label prefers current over closed locations, this device's (or "", which every checkout shares) over others,
 * then the latest; with no location, the title. The view's own rows decide, so a lower view that cannot see an event
 * can show another label.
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
 * Two spellings with one fold may name one file on a case- or normalisation-insensitive file system; only the file
 * system can say, so the fold selects candidates and decides nothing.
 */
export function foldPath(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/** title must be well-formed: SQLite would replace lone surrogates, changing it. */
function readPut(payload: Readonly<Record<string, unknown>>): { docKind: DocKind; title: string } | null {
  const { docKind, title } = payload;
  if (typeof docKind !== "string" || !(DOC_KINDS as readonly string[]).includes(docKind)) return null;
  if (typeof title !== "string" || !title.isWellFormed()) return null;
  return { docKind: docKind as DocKind, title };
}

type Location = { device: string; path: string };

/** volume is present exactly when device is not "". */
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

/** A project path is not checked for NFC: a payload from another store is projected as written. */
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

/** Absolute paths are stored as the system reports them, so only their form is checked. */
function isDevicePath(value: unknown): value is string {
  if (!fitsStringRules(value)) return false;
  if (value.startsWith("~/"))
    return value
      .slice(2)
      .split("/")
      .every((s) => s !== "" && s !== "." && s !== "..");
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/]+\\[^\\/]+/.test(value);
}

function passes(check: (value: unknown) => unknown, value: unknown): boolean {
  try {
    check(value);
    return true;
  } catch {
    return false;
  }
}

type VersionFields = {
  version: string;
  sourceHash: string;
  textHash: string;
  outlineHash: string;
  extractor: string;
  bytes: number;
};

/**
 * requires may also name the source in legacy events. The version id is not recomputed: changing its algorithm must
 * not make older code skip valid events.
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

export type DocumentsQuery = { scope: string; maxTier: Tier; includeDeleted?: boolean };

export type DocumentQuery = { scope: string; docId: string; maxTier: Tier };

export type DocumentRecord = {
  docId: string;
  scope: string;
  /** Encoded in the document id, unchanged across views; not maxTier. */
  tier: Tier;
  /** The label, computed with this store's device id, so another store can show another label. */
  source: string;
  docKind: DocKind;
  title: string;
  meta: Record<string, unknown>;
  currentVersion: string | null;
  deleted: boolean;
};

type VersionRecord = {
  version: string;
  /** Of the original file, for identity only: no blob of it is kept. */
  sourceHash: string;
  textHash: string;
  outlineHash: string;
  extractor: string;
  bytes: number;
  /** Of the doc.version event that first added this version. */
  seq: number;
  atMs: number;
};

type LocationRecord = {
  /** "" for a path relative to the project root, which every checkout shares. */
  device: string;
  /** Relative to the project root; under the home directory as ~/…; otherwise absolute. */
  path: string;
  /** Written like path (~ for the home directory itself); null for a project path. */
  volume: string | null;
  sinceSeq: number;
  /** null while the location is current. */
  untilSeq: number | null;
};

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

export type LocationHolder = { docId: string; opened: number[] };

/**
 * Removed documents included. The first is the one whose earliest open doc.locate there came first, and ingest takes it
 * as its target, closing the location on the others.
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

/** The open rows of one { device, path }; volume is the one the latest doc.locate recorded. */
export type CurrentLocation = {
  device: string;
  path: string;
  volume: string | null;
  opened: number[];
  first: number;
  last: number;
};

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

/** Pass a checkDocumentsQuery result. */
export function documentsQuery(db: DatabaseSync, query: DocumentsQuery): DocumentRecord[] {
  const onlyLive = query.includeDeleted === true ? "" : " AND deleted = 0";
  return db
    .prepare(`SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE max_tier = ? AND scope = ?${onlyLive} ORDER BY doc_id`)
    .all(query.maxTier, query.scope)
    .map(documentOfRow);
}

/** A deleted document is returned with deleted set. Pass a checkDocumentQuery result. */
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
