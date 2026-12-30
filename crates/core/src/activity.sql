-- Call and failure positions are the existing session_read ordinals. Normal
-- returns have no retained unit, so a refresh never renumbers older citations.
CREATE TABLE tool_events (
    slot UINTEGER NOT NULL, pos UINTEGER, ts_ms BIGINT NOT NULL,
    kind VARCHAR NOT NULL, call_id VARCHAR, tool VARCHAR
);
CREATE TABLE tool_paths (
    slot UINTEGER NOT NULL, pos UINTEGER NOT NULL,
    file_path VARCHAR NOT NULL, action VARCHAR NOT NULL
);
