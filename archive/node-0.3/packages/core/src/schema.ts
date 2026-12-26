// Schema is applied in the caller's write transaction. Regular tables are STRICT; FTS5 virtual tables cannot be.
import type { DatabaseSync } from "node:sqlite";
import { StoreError } from "./errors.ts";

export type Schema = {
  readonly file: "journal.db" | "state.db" | "store.lock" | "index.db" | "sessions.db" | "vectors.db";
  readonly applicationId: number;
  readonly userVersion: number;
  readonly journalMode: "wal" | "delete";
  readonly ddl: string;
  /** Excludes indexes and FTS5 shadow tables. The projector clears tables by these names. */
  readonly tables: readonly string[];
};

// SQLite does not store comments between DDL statements. Comments within a DDL
// statement are kept in sqlite_schema without affecting its meaning.
const JOURNAL_DDL = `
CREATE TABLE meta(
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID, STRICT;
-- Rows: device_id, created_ms, and journal_id (16 random bytes in base64url, written once with the journal; derived
-- files record it to tell this journal from any other).

CREATE TABLE events(
  seq      INTEGER PRIMARY KEY,   -- the journal's order, which replay follows; events are never deleted, so never reused
  at_ms    INTEGER NOT NULL,      -- wall-clock time of the append in milliseconds: information, never an order
  scope    TEXT NOT NULL,
  tier     TEXT NOT NULL CHECK(tier IN ('open','personal','sensitive')),
  stream   TEXT NOT NULL CHECK(stream IN ('library','registry','trace')),
  actor    TEXT NOT NULL,
  entry    TEXT NOT NULL,
  kind     TEXT NOT NULL,
  subject  TEXT NOT NULL,
  payload  TEXT NOT NULL CHECK(json_valid(payload)),
  evidence TEXT CHECK(evidence IS NULL OR json_valid(evidence))
) STRICT;

CREATE INDEX events_replay ON events(stream, scope, seq);

CREATE TABLE requires(
  seq  INTEGER NOT NULL REFERENCES events(seq) ON DELETE CASCADE,
  blob TEXT NOT NULL CHECK(length(blob) = 64),
  PRIMARY KEY(seq, blob)
) WITHOUT ROWID, STRICT;
`;

const STATE_DDL = `
CREATE TABLE cursor(
  id         INTEGER PRIMARY KEY CHECK(id = 1),
  seq        INTEGER NOT NULL,   -- the last journal seq applied
  reducers   TEXT NOT NULL,
  journal_id TEXT NOT NULL
) STRICT;

-- Events a reducer skipped, counted by kind: an unknown kind under its name, a malformed event as <kind>!.
CREATE TABLE skipped(
  stream   TEXT NOT NULL,
  scope    TEXT NOT NULL,
  max_tier TEXT NOT NULL,
  kind     TEXT NOT NULL,
  n        INTEGER NOT NULL,
  PRIMARY KEY(stream, scope, max_tier, kind)
) WITHOUT ROWID, STRICT;

-- Registry stream.
CREATE TABLE projects(
  max_tier TEXT NOT NULL,
  scope    TEXT NOT NULL,
  name     TEXT NOT NULL,
  removed  INTEGER NOT NULL DEFAULT 0 CHECK(removed IN (0, 1)),
  PRIMARY KEY(max_tier, scope)
) WITHOUT ROWID, STRICT;

CREATE TABLE project_aliases(
  max_tier  TEXT NOT NULL,
  scope     TEXT NOT NULL,            -- the project that claims this alias
  type      TEXT NOT NULL,
  value     TEXT NOT NULL,
  device_id TEXT NOT NULL,
  seq       INTEGER NOT NULL,         -- the claiming event: the latest claim of an alias owns it
  PRIMARY KEY(max_tier, scope, type, value, device_id)
) WITHOUT ROWID, STRICT;

-- Library stream.
CREATE TABLE documents(
  max_tier        TEXT NOT NULL,
  scope           TEXT NOT NULL,
  doc_id          TEXT NOT NULL,
  tier            TEXT NOT NULL,
  source          TEXT NOT NULL,  -- the label, computed from locations and title with this store's device id
  doc_kind        TEXT NOT NULL,
  title           TEXT NOT NULL,
  meta            TEXT NOT NULL CHECK(json_valid(meta)),
  current_version TEXT,
  deleted         INTEGER NOT NULL CHECK(deleted IN (0, 1)),
  PRIMARY KEY(max_tier, scope, doc_id)
) WITHOUT ROWID, STRICT;

CREATE TABLE versions(
  max_tier     TEXT NOT NULL,
  scope        TEXT NOT NULL,
  doc_id       TEXT NOT NULL,
  version      TEXT NOT NULL,
  source_hash  TEXT NOT NULL,
  text_hash    TEXT NOT NULL,
  outline_hash TEXT NOT NULL,
  extractor    TEXT NOT NULL,
  bytes        INTEGER NOT NULL,
  seq          INTEGER NOT NULL,      -- the doc.version event that first added this version
  at_ms        INTEGER NOT NULL,      -- and its time: when the version entered the library
  PRIMARY KEY(max_tier, scope, doc_id, version)
) WITHOUT ROWID, STRICT;
CREATE INDEX versions_source ON versions(max_tier, scope, source_hash);

-- Where a document's file is or was: one row per doc.locate. Closed rows stay, so a path can be traced back in time.
CREATE TABLE locations(
  max_tier      TEXT NOT NULL,
  scope         TEXT NOT NULL,
  doc_id        TEXT NOT NULL,
  device        TEXT NOT NULL,   -- '' for a project-relative path
  path          TEXT NOT NULL,
  path_fold     TEXT NOT NULL,   -- path in Unicode NFC, lower-cased: where ingest looks for another spelling of a path
  volume        TEXT,            -- NULL for a project-relative path
  since_seq     INTEGER NOT NULL, -- the doc.locate that opened this row
  until_seq     INTEGER,          -- the doc.unlocate that closed it; NULL while current
  PRIMARY KEY(max_tier, scope, doc_id, device, path, since_seq)
) WITHOUT ROWID, STRICT;
CREATE INDEX locations_current ON locations(max_tier, device, scope, path) WHERE until_seq IS NULL;
CREATE INDEX locations_fold ON locations(max_tier, device, scope, path_fold) WHERE until_seq IS NULL;

CREATE TABLE evidence_records(
 max_tier TEXT NOT NULL, scope TEXT NOT NULL, id TEXT NOT NULL,
 seq INTEGER NOT NULL, at_ms INTEGER NOT NULL, tier TEXT NOT NULL, doc_id TEXT NOT NULL,
 version TEXT NOT NULL, start_byte INTEGER NOT NULL, end_byte INTEGER NOT NULL,
 quote_hash TEXT NOT NULL, topic_key TEXT NOT NULL,
 fact TEXT NOT NULL CHECK(json_valid(fact)), origin TEXT NOT NULL,
 PRIMARY KEY(max_tier,scope,id)
) WITHOUT ROWID, STRICT;
CREATE INDEX evidence_topics ON evidence_records(max_tier,scope,topic_key);

CREATE TABLE concepts(
 max_tier TEXT NOT NULL, scope TEXT NOT NULL, topic TEXT NOT NULL,
 PRIMARY KEY(max_tier,scope,topic)
) WITHOUT ROWID, STRICT;
CREATE TABLE concept_aliases(
 max_tier TEXT NOT NULL, scope TEXT NOT NULL, alias TEXT NOT NULL, topic TEXT NOT NULL, record_id TEXT NOT NULL,
 PRIMARY KEY(max_tier,scope,alias,topic,record_id)
) WITHOUT ROWID, STRICT;
CREATE TABLE evidence_edges(
 max_tier TEXT NOT NULL, scope TEXT NOT NULL, newer TEXT NOT NULL, older TEXT NOT NULL,
 relation TEXT NOT NULL CHECK(relation IN ('supersedes','reaffirms','refines','reconsiders','contradicts')),
 PRIMARY KEY(max_tier,scope,newer)
) WITHOUT ROWID, STRICT;
CREATE INDEX evidence_incoming ON evidence_edges(max_tier,scope,older);
CREATE TABLE evidence_scans(
 max_tier TEXT NOT NULL, scope TEXT NOT NULL, scan TEXT NOT NULL,
 PRIMARY KEY(max_tier,scope,scan)
) WITHOUT ROWID, STRICT;
`;

// A read from lock acquires the shared lock. The empty STRICT table needs one
// column to satisfy SQLite, so it declares an integer primary key.
const LOCK_DDL = `
CREATE TABLE lock(
  id INTEGER PRIMARY KEY
) STRICT;
`;

/** Version 3 is the single-machine format; openJournalDb refuses versions 1 and 2. */
export const JOURNAL_SCHEMA: Schema = {
  file: "journal.db",
  applicationId: 1095586644,
  userVersion: 3,
  journalMode: "wal",
  ddl: JOURNAL_DDL,
  tables: ["meta", "events", "requires"],
};

export const STATE_SCHEMA: Schema = {
  file: "state.db",
  applicationId: 1095586645,
  userVersion: 5,
  journalMode: "wal",
  ddl: STATE_DDL,
  tables: [
    "cursor",
    "skipped",
    "projects",
    "project_aliases",
    "documents",
    "versions",
    "locations",
    "evidence_records",
    "evidence_edges",
    "concepts",
    "concept_aliases",
    "evidence_scans",
  ],
};

/**
 * Contentless: text columns read as NULL, and callers read text by blob range. contentless_delete allows deletion by
 * rowid, which equals chunks.chunk_id. JavaScript splits CJK before insertion.
 */
export const CHUNK_FTS_DDL = `CREATE VIRTUAL TABLE chunk_fts USING fts5(
  terms, pairs, h_terms, h_pairs,
  content='', contentless_delete=1, tokenize='unicode61'
);`;

const FACT_COLUMNS = `start_byte INTEGER NOT NULL CHECK(start_byte >= 0),
  end_byte INTEGER NOT NULL CHECK(end_byte > start_byte),
  topic_key TEXT NOT NULL,
  fact TEXT NOT NULL CHECK(json_valid(fact)),
  kind TEXT AS (fact ->> 'kind'),
  stance TEXT AS (fact ->> 'stance'),
  claim TEXT AS (fact ->> 'claim'),
  at_ms INTEGER NOT NULL`;

const UNIT_ALIASES = `CREATE TABLE unit_aliases(
  unit_id INTEGER NOT NULL, alias TEXT NOT NULL,
  PRIMARY KEY(unit_id,alias)
) WITHOUT ROWID, STRICT;
CREATE INDEX unit_keys ON unit_aliases(alias);`;

const INDEX_DDL = `
CREATE TABLE index_meta(
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID, STRICT;
-- Rows: tokenizer_rev, chunker_rev, unicode (process.versions.unicode), reducers (state.db's cursor.reducers),
-- view_rev, and journal (the meta.journal_id of the journal the index was built from).

CREATE TABLE sync(
  id       INTEGER PRIMARY KEY CHECK(id = 1),
  build_id TEXT NOT NULL,      -- names this build: 16 hex characters, new each time the index is wiped
  generation INTEGER NOT NULL DEFAULT 0,
  high_seq INTEGER NOT NULL,   -- the newest journal seq a sync started from, or -1
  done_seq INTEGER NOT NULL    -- the newest journal seq a sync completed, or -1
) STRICT;

CREATE TABLE docs(
  scope        TEXT NOT NULL,
  doc_id       TEXT NOT NULL,
  tier         TEXT NOT NULL,
  doc_kind     TEXT NOT NULL,
  version      TEXT NOT NULL,
  text_hash    TEXT NOT NULL,         -- the extracted text the chunks were built from
  outline_hash TEXT NOT NULL,         -- the outline the chunks were built from
  title        TEXT NOT NULL,
  source       TEXT NOT NULL,         -- the label the chunks' heading text was built with
  status       TEXT NOT NULL CHECK(status IN ('indexed','failed')),
  note         TEXT,                  -- the error code when status is 'failed'
  chunks       INTEGER NOT NULL,
  history_count  INTEGER NOT NULL DEFAULT 0,
  history_failed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(scope, doc_id)
) WITHOUT ROWID, STRICT;

CREATE INDEX failed_docs ON docs(scope) WHERE status='failed' OR history_failed>0;
CREATE TABLE chunks(
  chunk_id   INTEGER PRIMARY KEY,     -- also the chunk's rowid in chunk_fts
  scope      TEXT NOT NULL,
  doc_id     TEXT NOT NULL,
  ordinal    INTEGER NOT NULL,
  start_byte INTEGER NOT NULL,
  end_byte   INTEGER NOT NULL,
  section    INTEGER NOT NULL,
  noise      INTEGER NOT NULL DEFAULT 0,
  UNIQUE(scope, doc_id, ordinal)
) STRICT;

${CHUNK_FTS_DDL}
CREATE TABLE doc_units(
  unit_id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL, doc_id TEXT NOT NULL, version TEXT NOT NULL,
  text_hash TEXT NOT NULL, seq INTEGER NOT NULL,
  ${FACT_COLUMNS},
  UNIQUE(scope,doc_id,version,start_byte,topic_key)
) STRICT;
CREATE INDEX doc_topics ON doc_units(topic_key);
${UNIT_ALIASES}
`;

/** Clear the FTS5 shadow tables through chunk_fts with delete-all. */
export const INDEX_SCHEMA: Schema = {
  file: "index.db",
  applicationId: 1095586647,
  userVersion: 4,
  journalMode: "wal",
  ddl: INDEX_DDL,
  tables: ["index_meta", "sync", "docs", "chunks", "chunk_fts", "doc_units", "unit_aliases"],
};

const VECTORS_DDL = `
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID, STRICT;
-- Rows: model, dims, embed_rev, chunker_rev. None until the first plan (vectors.ts); dims, the vectors' length rounded
-- up to a multiple of 16, is written with the first vectors.

CREATE TABLE doc_vectors(
  scope        TEXT NOT NULL,
  doc_id       TEXT NOT NULL,
  text_hash    TEXT NOT NULL,   -- with outline_hash, title, source and chunks: everything the embedded text was built from
  outline_hash TEXT NOT NULL,
  title        TEXT NOT NULL,
  source       TEXT NOT NULL,
  status       TEXT NOT NULL CHECK(status IN ('embedded','failed')),
  note         TEXT,            -- why, when status is 'failed'; 'shortened' or NULL when 'embedded' (vectors.ts)
  chunks       INTEGER NOT NULL,
  vectors      BLOB,            -- chunks * dims signed bytes in ordinal order, then chunks float32 inverse norms; NULL when failed
  UNIQUE(scope, doc_id)
) STRICT;
`;

/**
 * A lexical rebuild leaves vectors.db alone: its rows name the documents they were made from, so only a change of the
 * text, the model or the code drops them.
 */
export const VECTORS_SCHEMA: Schema = {
  file: "vectors.db",
  applicationId: 1095586650,
  userVersion: 1,
  journalMode: "wal",
  ddl: VECTORS_DDL,
  tables: ["meta", "doc_vectors"],
};

// The retained database keeps of tool results only the excerpts of failed and web-lookup results. A replacement gets
// a new internal session key and entry row IDs so stale index hits cannot refer to unrelated text.

/**
 * Optional resume state, created on write without changing the database's identity; a nullable title column is added
 * later. Resume only if session_key and parsed still match and title is set. Older writers can replace sessions
 * without updating this table because a new session key invalidates the old row.
 */
export const KEPT_SESSION_PREFIXES_DDL = `CREATE TABLE IF NOT EXISTS session_prefixes(
  id TEXT PRIMARY KEY,
  session_key INTEGER NOT NULL,
  parsed INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  last_ts INTEGER NOT NULL
) STRICT`;

/** Catch-up installs it in older databases without changing their identity. */
export const KEPT_SESSIONS_RECENT_INDEX = "CREATE INDEX IF NOT EXISTS sessions_recent ON sessions(last_ms DESC, id)";

const KEPT_SESSIONS_DDL = `
CREATE TABLE session_meta(
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID, STRICT;

CREATE TABLE harnesses(
  harness   TEXT PRIMARY KEY,           -- a session source's id: claude, codex, pi
  root      TEXT NOT NULL,              -- that source's session directory at the last catch-up
  present   INTEGER NOT NULL CHECK(present IN (0, 1)),
  synced_ms INTEGER NOT NULL
) WITHOUT ROWID, STRICT;

CREATE TABLE files(
  id       TEXT PRIMARY KEY,
  path     TEXT NOT NULL,
  rel      TEXT NOT NULL,
  harness  TEXT NOT NULL,
  size     INTEGER NOT NULL,            -- size and modification time (microseconds) when collected: a change to either collects the file again
  mtime_us INTEGER NOT NULL,
  parsed   INTEGER NOT NULL,            -- bytes parsed: the end of the last complete line
  unknown  INTEGER NOT NULL,            -- lines skipped: of an unknown type
  bad      INTEGER NOT NULL,            -- lines skipped: not a JSON object, or a required field missing
  huge     INTEGER NOT NULL,            -- lines skipped: over 32 MiB
  parser_rev TEXT NOT NULL,             -- 's' and the source's revision that parsed it; any other value counts as revision 0
  collected_ms INTEGER NOT NULL,
  gone_ms  INTEGER,
  rejected_size INTEGER,
  rejected_mtime_us INTEGER
) WITHOUT ROWID, STRICT;

CREATE TABLE sessions(
  session_key INTEGER PRIMARY KEY AUTOINCREMENT,
  id          TEXT NOT NULL UNIQUE REFERENCES files(id) ON DELETE CASCADE,
  harness     TEXT NOT NULL,
  native_id   TEXT NOT NULL,            -- the source's own session id
  cwd         TEXT NOT NULL,
  first_ms    INTEGER NOT NULL,
  last_ms     INTEGER NOT NULL,
  title       TEXT NOT NULL,            -- the user's first sentence, at most 200 bytes
  subagent    INTEGER NOT NULL CHECK(subagent IN (0, 1)),
  entries     INTEGER NOT NULL
) STRICT;

CREATE INDEX sessions_native ON sessions(native_id);
${KEPT_SESSIONS_RECENT_INDEX};

CREATE TABLE entries(
  entry_id    INTEGER PRIMARY KEY AUTOINCREMENT, -- also the rowid of entry_fts in the derived index
  session_key INTEGER NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
  ordinal     INTEGER NOT NULL,         -- position in the session, from 0
  role        TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'tool')),
  ts_ms       INTEGER NOT NULL,
  line_start  INTEGER NOT NULL,         -- byte offset and length of its line in the file, without the newline
  line_bytes  INTEGER NOT NULL,
  part        INTEGER NOT NULL,         -- its position among the entries of that line
  text        TEXT NOT NULL,
  cut         INTEGER NOT NULL CHECK(cut IN (0, 1)),
  origin      TEXT,                     -- NULL for what the conversation said; else which other text of the source it is (no CHECK)
  UNIQUE(session_key, ordinal)
) STRICT;

CREATE TABLE forgotten(
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  native_id TEXT,
  main INTEGER NOT NULL CHECK(main IN (0, 1))
) WITHOUT ROWID, STRICT;
`;

/**
 * Authoritative, so an older version is upgraded in place, never rebuilt. entries.origin is the last column of entries
 * in new and upgraded files alike.
 */
export const KEPT_SESSIONS_SCHEMA: Schema = {
  file: "sessions.db",
  applicationId: 1095586649,
  userVersion: 2,
  journalMode: "wal",
  ddl: KEPT_SESSIONS_DDL,
  tables: ["session_meta", "harnesses", "files", "sessions", "entries", "forgotten"],
};

/**
 * The caller has read version 1 under its write lock. Nothing is rewritten: SQLite adds a nullable column by editing
 * the table's schema text, and every existing row reads NULL there.
 */
export function upgradeKeptSessions(db: DatabaseSync): void {
  db.exec("ALTER TABLE entries ADD COLUMN origin TEXT; PRAGMA user_version = 2;");
}

// Entry IDs bind the index to immutable retained text.
const SESSIONS_DDL = `
CREATE TABLE session_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID, STRICT;
CREATE TABLE indexed_sessions(
  session_key INTEGER PRIMARY KEY,
  first_entry INTEGER NOT NULL,
  last_entry INTEGER NOT NULL
) STRICT;

${CHUNK_FTS_DDL.replace("chunk_fts", "entry_fts")}
CREATE TABLE entry_units(
  unit_id INTEGER PRIMARY KEY,
  entry_id INTEGER NOT NULL,
  ${FACT_COLUMNS},
  UNIQUE(entry_id,start_byte,topic_key)
) STRICT;
CREATE INDEX entry_topics ON entry_units(topic_key);
${UNIT_ALIASES}
CREATE TABLE entry_noise(entry_id INTEGER PRIMARY KEY) STRICT;
`;

/** Rebuild only the index. */
export const SESSIONS_SCHEMA: Schema = {
  file: "sessions.db",
  applicationId: 1095586648,
  userVersion: 3,
  journalMode: "wal",
  ddl: SESSIONS_DDL,
  tables: ["session_meta", "indexed_sessions", "entry_fts", "entry_units", "entry_noise", "unit_aliases"],
};

export const LOCK_SCHEMA: Schema = {
  file: "store.lock",
  applicationId: 1095586646,
  userVersion: 1,
  journalMode: "delete",
  ddl: LOCK_DDL,
  tables: ["lock"],
};

export type Identity = { applicationId: number; userVersion: number };

/**
 * Reads page 1 only, so it works even when a table page is damaged. In an active transaction this read pins the read
 * lock, which provides the shared barrier.
 */
export function readIdentity(db: DatabaseSync): Identity {
  return {
    applicationId: Number(db.prepare("PRAGMA application_id").get()?.application_id),
    userVersion: Number(db.prepare("PRAGMA user_version").get()?.user_version),
  };
}

/**
 * Tables and identity go in one transaction: a crash before commit leaves an empty database with zero identity, which
 * the open retries, never a partial schema.
 */
export function applySchema(db: DatabaseSync, schema: Schema): void {
  db.exec(schema.ddl);
  // PRAGMA arguments cannot be bound. Both values are fixed integer constants.
  db.exec(`PRAGMA application_id = ${schema.applicationId}; PRAGMA user_version = ${schema.userVersion};`);
}

export function missingFtsSupport(cause: unknown): StoreError | undefined {
  if (
    cause instanceof Error &&
    "code" in cause &&
    cause.code === "ERR_SQLITE_ERROR" &&
    /no such module: fts5|unrecognized (?:option|parameter): ["']?contentless_delete/i.test(cause.message)
  ) {
    return new StoreError(
      "NotAvailable",
      "the search index needs SQLite 3.43 or newer with FTS5 and contentless_delete; use a supported official Node build",
      { cause },
    );
  }
  return undefined;
}
