CREATE TABLE meta(
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID, STRICT;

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

CREATE TABLE cursor(
  id         INTEGER PRIMARY KEY CHECK(id = 1),
  seq        INTEGER NOT NULL,   -- the last journal seq applied
  reducers   TEXT NOT NULL,
  journal_id TEXT NOT NULL
) STRICT;

CREATE TABLE skipped(
  stream   TEXT NOT NULL,
  scope    TEXT NOT NULL,
  max_tier TEXT NOT NULL,
  kind     TEXT NOT NULL,
  n        INTEGER NOT NULL,
  PRIMARY KEY(stream, scope, max_tier, kind)
) WITHOUT ROWID, STRICT;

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

CREATE TABLE index_meta(
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID, STRICT;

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

CREATE VIRTUAL TABLE chunk_fts USING fts5(
  terms, pairs, h_terms, h_pairs,
  content='', contentless_delete=1, tokenize='unicode61'
);

CREATE TABLE doc_units(
  unit_id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL, doc_id TEXT NOT NULL, version TEXT NOT NULL,
  text_hash TEXT NOT NULL, seq INTEGER NOT NULL,
  start_byte INTEGER NOT NULL CHECK(start_byte >= 0),
  end_byte INTEGER NOT NULL CHECK(end_byte > start_byte),
  topic_key TEXT NOT NULL,
  fact TEXT NOT NULL CHECK(json_valid(fact)),
  kind TEXT AS (fact ->> 'kind'),
  stance TEXT AS (fact ->> 'stance'),
  claim TEXT AS (fact ->> 'claim'),
  at_ms INTEGER NOT NULL,
  UNIQUE(scope,doc_id,version,start_byte,topic_key)
) STRICT;

CREATE INDEX doc_topics ON doc_units(topic_key);

CREATE TABLE unit_aliases(
  unit_id INTEGER NOT NULL, alias TEXT NOT NULL,
  PRIMARY KEY(unit_id,alias)
) WITHOUT ROWID, STRICT;

CREATE INDEX unit_keys ON unit_aliases(alias);
