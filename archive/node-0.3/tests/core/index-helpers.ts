// Share full-text index fixtures and assertions. Read index.db and state.db through independent connections to check stored rows,
// not just what production queries return. Observer hooks are scoped to handles in the current test; all writes use temporary stores.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import type { AppendInput, AppendReceipt } from "../../packages/core/src/append.ts";
import { getBlob } from "../../packages/core/src/blobs.ts";
import { chunkDocument } from "../../packages/core/src/chunk.ts";
import { docVersion } from "../../packages/core/src/encoding.ts";
import { type Outline, parseOutline, serializeOutline } from "../../packages/core/src/extract.ts";
import { newDocId, type Tier, tierOfId } from "../../packages/core/src/ids.ts";
import type { IngestFileResult } from "../../packages/core/src/ingest-file.ts";
import type { IndexRevs } from "../../packages/core/src/observers.ts";
import type { DocKind } from "../../packages/core/src/reducers/library.ts";
import type { Store } from "../../packages/core/src/store.ts";
import { buildMatch } from "../../packages/core/src/tokenize.ts";
import { observersFor } from "./observer-helpers.ts";
import type { Row } from "./state-helpers.ts";

/** Scope used for test documents. */
export const SCOPE = "user";

/** Resolve derived/index.db. */
export function indexPath(home: string): string {
  return join(home, "derived", "index.db");
}

/** An index revision one step newer than value: the number after the letter, the next Unicode major version, or a roster with one reducer more. */
export function nextRev(field: keyof IndexRevs, value: string): string {
  if (field === "unicode") return `${Number(value.split(".")[0]) + 1}.0`;
  if (field === "reducers") return `${value} zzz@1`;
  return value.replace(/\d+$/, (n) => String(Number(n) + 1));
}

/** Encode a string as UTF-8 bytes. */
export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Copy a SQLite row to a plain object because deepStrictEqual compares prototypes and node:sqlite rows have null prototypes. */
function plain(row: Record<string, unknown>): Row {
  return { ...row } as Row;
}

// Independent reads of index and state

/** Snapshot all index metadata, the sync row, document and chunk rows, and FTS rowids. */
export type IndexDump = {
  meta: Record<string, string>;
  sync: Row | null;
  docs: Row[];
  chunks: Row[];
  ftsRowids: number[];
};

/**
 * Read index.db independently, sorting documents by scope and ID and chunks by scope, ID, and ordinal.
 * Assert the file already exists because opening a missing path would create it and invalidate no-create tests.
 * This is read-only and can run with other connections open in WAL mode.
 */
export function readIndex(home: string): IndexDump {
  assert.ok(existsSync(indexPath(home)), "index.db exists");
  const db = new DatabaseSync(indexPath(home), { timeout: 5000 });
  try {
    const meta: Record<string, string> = {};
    for (const row of db.prepare("SELECT key, value FROM index_meta ORDER BY key").all()) {
      meta[String(row.key)] = String(row.value);
    }
    const syncRow = db.prepare("SELECT * FROM sync WHERE id = 1").get();
    return {
      meta,
      sync: syncRow === undefined ? null : plain(syncRow),
      docs: db.prepare("SELECT * FROM docs ORDER BY scope, doc_id").all().map(plain),
      chunks: db.prepare("SELECT * FROM chunks ORDER BY scope, doc_id, ordinal").all().map(plain),
      ftsRowids: db
        .prepare("SELECT rowid FROM chunk_fts ORDER BY rowid")
        .all()
        .map((row) => Number(row.rowid)),
    };
  } finally {
    db.close();
  }
}

/** Keep content independent of the build run: document rows, chunk rows without chunk_id, and index metadata. Use it to compare independent builds. */
export function comparable(dump: IndexDump): { meta: Record<string, string>; docs: Row[]; chunks: Row[] } {
  return {
    meta: dump.meta,
    docs: dump.docs,
    chunks: dump.chunks.map(({ chunk_id: _id, ...rest }) => rest),
  };
}

/**
 * MATCH chunk_fts with buildMatch(query), join by chunk ID, and return sorted unique document IDs.
 * Read directly through a test connection rather than exercising the search API.
 */
export function matchDocs(home: string, query: string): string[] {
  const expression = buildMatch(query);
  assert.ok(expression !== null, `query ${query} has something to match`);
  const db = new DatabaseSync(indexPath(home), { timeout: 5000 });
  try {
    return db
      .prepare(
        `SELECT DISTINCT c.doc_id FROM chunk_fts JOIN chunks c ON c.chunk_id = chunk_fts.rowid
          WHERE chunk_fts MATCH ? ORDER BY c.doc_id`,
      )
      .all(expression)
      .map((row) => String(row.doc_id));
  } finally {
    db.close();
  }
}

/** Expected document content, label and kind, with eight columns named as in index.db. */
export type DesiredDoc = {
  scope: string;
  doc_id: string;
  tier: string;
  doc_kind: string;
  version: string;
  text_hash: string;
  outline_hash: string;
  title: string;
  source: string;
};

/**
 * Read non-deleted documents with a current version in the sensitive view, joining each to its current version.
 * Catch up projection before reading state.db through this independent connection.
 */
export function desiredDocs(home: string): DesiredDoc[] {
  const db = new DatabaseSync(join(home, "derived", "state.db"), { timeout: 5000 });
  try {
    return db
      .prepare(
        `SELECT d.scope, d.doc_id, d.tier, d.doc_kind, d.current_version AS version, v.text_hash, v.outline_hash, d.title,
                d.source
           FROM documents d
           JOIN versions v ON v.max_tier = d.max_tier AND v.scope = d.scope AND v.doc_id = d.doc_id
                          AND v.version = d.current_version
          WHERE d.max_tier = 'sensitive' AND d.deleted = 0 AND d.current_version IS NOT NULL
          ORDER BY d.scope, d.doc_id`,
      )
      .all()
      .map((row) => plain(row) as unknown as DesiredDoc);
  } finally {
    db.close();
  }
}

/** Read the state cursor directly and express it as an index snapshot. */
export function stateCursor(home: string): { seq: number } {
  const db = new DatabaseSync(join(home, "derived", "state.db"), { timeout: 5000 });
  try {
    const row = db.prepare("SELECT seq FROM cursor WHERE id = 1").get();
    assert.ok(row !== undefined, "state.db has a cursor");
    return { seq: Number(row.seq) };
  } finally {
    db.close();
  }
}

/** Convert the sync row's high or done cursor to { seq }. */
export function syncSnapshot(dump: IndexDump, which: "high" | "done"): { seq: number } {
  assert.ok(dump.sync !== null, "index.db has a sync row");
  return { seq: Number(dump.sync[`${which}_seq`]) };
}

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Extract the eight content, label and kind columns matching DesiredDoc. */
export function contentOf(row: Row | DesiredDoc): Row {
  const columns = [
    "scope",
    "doc_id",
    "tier",
    "doc_kind",
    "version",
    "text_hash",
    "outline_hash",
    "title",
    "source",
  ] as const;
  const source = row as Record<string, unknown>;
  return Object.fromEntries(columns.map((c) => [c, source[c]])) as Row;
}

/**
 * Assert exact document rows and all per-document completeness invariants, then return the index snapshot.
 */
export function assertIndexMatchesState(home: string, label = "index"): IndexDump {
  const dump = readIndex(home);
  assert.deepEqual(
    dump.docs.map(contentOf),
    desiredDocs(home).map(contentOf),
    `${label}: docs is exactly the desired set`,
  );
  assertDocumentsComplete(home, dump, label);
  return dump;
}

/**
 * Check internal completeness independently of whether the index holds the desired version.
 * Indexed documents must match chunks computed from their stored text and outline blobs, with the right chunk count and no note.
 * Failed documents must have no chunks, count zero, and a nonempty error code. Every chunk must have a document,
 * and FTS rowids must match chunk IDs exactly, with no orphan rows.
 */
export function assertDocumentsComplete(home: string, dump: IndexDump, label = "index"): void {
  const owners = new Set(dump.docs.map((d) => `${d.scope} ${d.doc_id}`));
  assert.deepEqual(
    dump.chunks.filter((c) => !owners.has(`${c.scope} ${c.doc_id}`)),
    [],
    `${label}: every chunk belongs to a docs row`,
  );
  const blobs = join(home, "truth", "blobs");
  for (const doc of dump.docs) {
    const own = dump.chunks.filter((c) => c.scope === doc.scope && c.doc_id === doc.doc_id);
    if (doc.status === "failed") {
      assert.equal(own.length, 0, `${label}: failed ${doc.doc_id} has no chunks`);
      assert.equal(doc.chunks, 0, `${label}: failed ${doc.doc_id} counts no chunks`);
      assert.ok(typeof doc.note === "string" && doc.note !== "", `${label}: failed ${doc.doc_id} has a note`);
      continue;
    }
    assert.equal(doc.status, "indexed", `${label}: ${doc.doc_id} status`);
    assert.equal(doc.note, null, `${label}: indexed ${doc.doc_id} has no note`);
    const text = getBlob(blobs, String(doc.text_hash));
    const outline = parseOutline(strict.decode(getBlob(blobs, String(doc.outline_hash))));
    const expected = chunkDocument(text, outline).map((c) => ({
      ordinal: c.ordinal,
      start_byte: c.start,
      end_byte: c.end,
      section: c.section,
    }));
    assert.deepEqual(
      own.map((c) => ({ ordinal: c.ordinal, start_byte: c.start_byte, end_byte: c.end_byte, section: c.section })),
      expected,
      `${label}: chunks of ${doc.doc_id}`,
    );
    assert.equal(doc.chunks, expected.length, `${label}: chunk count of ${doc.doc_id}`);
  }
  assert.deepEqual(
    dump.ftsRowids,
    dump.chunks.map((c) => Number(c.chunk_id)).sort((a, b) => a - b),
    `${label}: chunk_fts holds one row per chunk and nothing else`,
  );
}

/**
 * Expose read and close for a persistent test connection's PRAGMA data_version.
 * A changed value means another connection committed to index.db. Use it to prove caught-up sync performs no writes.
 */
export function dataVersionProbe(path: string): { read(): number; close(): void } {
  assert.ok(existsSync(path), `${path} exists`);
  const db = new DatabaseSync(path, { timeout: 5000 });
  return {
    read: () => Number(db.prepare("PRAGMA data_version").get()?.data_version),
    close: () => db.close(),
  };
}

// Document fixtures

/**
 * Write dir/notes/<name>.md and ingest it into user scope with dir as the home directory, returning the ingest result.
 * The file's label is notes/<name>.md; repeated calls for the same name and tier find the same file at the same
 * location and update the same document or its metadata.
 */
export function ingestText(
  store: Store,
  dir: string,
  name: string,
  text: string,
  options: { tier?: Tier; docKind?: DocKind; title?: string } = {},
): IngestFileResult {
  mkdirSync(join(dir, "notes"), { recursive: true });
  const path = join(dir, "notes", `${name}.md`);
  writeFileSync(path, text);
  return store.ingestFile(
    {
      scope: SCOPE,
      tier: options.tier ?? "open",
      path,
      entry: "test",
      ...(options.docKind === undefined ? {} : { docKind: options.docKind }),
      ...(options.title === undefined ? {} : { title: options.title }),
    },
    { homeDir: dir },
  );
}

/** Build a user-scope library append input using the tier encoded in the document ID. */
export function libraryInput(doc: string, kind: string, payload: Record<string, unknown>): AppendInput {
  return {
    scope: SCOPE,
    tier: tierOfId(doc),
    stream: "library",
    kind,
    subject: doc,
    actor: "human",
    entry: "test",
    payload,
  };
}

/** Append doc.put for a new synthetic document in user scope, without a location, so its label is title; return its ID. */
export function putDoc(store: Store, name: string, tier: Tier = "open", title = name): string {
  const doc = newDocId(tier);
  store.append(libraryInput(doc, "doc.put", { docKind: "note", title }));
  return doc;
}

/** The doc.version payload fields and receipt returned by craftVersion. */
export type CraftedVersion = {
  version: string;
  sourceHash: string;
  textHash: string;
  outlineHash: string;
  extractor: string;
  bytes: number;
  receipt: AppendReceipt;
};

/**
 * Append a synthetic text@1 version to doc. Store text as both original and extracted text, and store the outline separately.
 * Raw bytes allow correctly hashed but invalid UTF-8. bytes is the byte count, not a character count.
 * Omit outlineText for a canonical empty outline, or supply arbitrary text to test corrupt outlines.
 * Omit version to derive it from the hashes, or supply one explicitly to test different blobs under the same version ID.
 */
export function craftVersion(
  store: Store,
  doc: string,
  text: string | Uint8Array,
  options: { outlineText?: string; version?: string } = {},
): CraftedVersion {
  const textBytes = typeof text === "string" ? utf8(text) : text;
  const outlineText =
    options.outlineText ?? serializeOutline({ format: 1, bytes: textBytes.byteLength, sections: [] } as Outline);
  const sourceHash = store.blobs.put(textBytes);
  const textHash = sourceHash;
  const outlineHash = store.blobs.put(utf8(outlineText));
  const extractor = "text@1";
  const version = options.version ?? docVersion(sourceHash, textHash, outlineHash, extractor);
  const payload = { version, sourceHash, textHash, outlineHash, extractor, bytes: textBytes.byteLength };
  const receipt = store.append({ ...libraryInput(doc, "doc.version", payload), requires: [sourceHash, outlineHash] });
  return { ...payload, receipt };
}

/** Resolve a blob's hash-prefix path so tests can delete or corrupt the file. */
export function blobFile(home: string, hash: string): string {
  return join(home, "truth", "blobs", hash.slice(0, 2), hash.slice(2, 4), hash);
}

/** Return the SHA-256 of bytes as hex. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// Test observer hooks

type Hooks = ReturnType<typeof observersFor>["index"];

/** Replace observersFor(t).index[name] with fn for this test and restore it at teardown, even on failure. */
export function setHook<K extends keyof Hooks>(t: TestContext, name: K, fn: Hooks[K]): void {
  const previous = observersFor(t).index[name];
  observersFor(t).index[name] = fn;
  t.after(() => {
    observersFor(t).index[name] = previous;
  });
}

/** Throw from a hook to simulate death: prior commits survive and subsequent work does not run. */
export class SimulatedDeath extends Error {}

/** Run fn and return whether it threw SimulatedDeath. Rethrow other errors. */
export function dies(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch (error) {
    if (error instanceof SimulatedDeath) return true;
    throw error;
  }
}
