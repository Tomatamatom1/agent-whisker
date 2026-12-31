# Native design and checks

[Quick start](../README.md#quick-start) · English · [简体中文](native.zh-CN.md)

Rust owns Chinese, mixed and English retrieval from ingestion to the CLI and MCP responses. DuckDB is the sole storage and query engine. The binary runs without Node, an extension download or a model server. The [Node architecture](../archive/node-0.3/docs/architecture.md) documents the older distribution.

## Boundaries

The design borrows three practices from Nana. A feature has one responsible module. State and resources have a lifetime only where they exist. Tests exercise a public operation and measure the outcome that matters to the caller.

| Responsibility | Owner | Observable contract |
| --- | --- | --- |
| Launch arguments and protocol | [CLI](../crates/cli/src/commands.rs), [stdio](../crates/cli/src/mcp.rs) | Both use [the same tool definitions](../crates/core/src/tools.rs). A bad line or argument fails one call. A frame may contain up to 1 MiB. |
| Text conversion | [Converters](../crates/cli/src/convert.rs) | Input comes over stdin. Each process gets its own working directory, a restricted environment, a 60 second limit and a 64 MiB output budget. |
| Search terms | [Tokenizer](../crates/core/src/lexical.rs) | Index and query use the same normalization and stemming. Quoted phrases are checked on retained text. |
| Session collection | [Discovery](../crates/core/src/ingest/sync.rs), [parsers](../crates/core/src/sessions.rs) | Skip unchanged files. A plain log resumes only after its saved prefix matches. A shorter parse or a different native ID leaves the earlier session readable. |
| Transactions | [Local service](../crates/cli/src/local.rs), [store](../crates/core/src/store.rs) | The collector serializes scheduled and manual writes. Each read checks the generation in its transaction. |
| Ranking and visibility | [Selection](../crates/core/src/query.rs), [ranking](../crates/core/src/query/rank.rs) | Apply scope, time, role and program filters before cutting off candidates. Only the current generation owns cached posting lists. |

## Storage and reads

`whisker.duckdb` holds source metadata, document versions, session entries, project roots, exclusions, forgotten-session markers and the inverted index. [Schema](../crates/core/src/schema.sql). A unit key combines a source slot with a zero-based ordinal. Callers use document or session IDs. `index repair` rebuilds postings but cannot recover lost source rows. Keep a backup of the database.

Initialization creates the database once. Following [DuckDB's process concurrency model](https://www.duckdb.org/docs/current/connect/concurrency), `service run` owns the read-write database on Unix. Clients send typed operations over the private `run/db.sock` socket with mode 0600. Only the CLI submits writes. Reads use a separate connection and check the generation in the transaction that fetches the text. Each commit updates data and generation in place. Failed transactions roll back. Idle clients hold no database lock. Standalone commands also work when the service is off.

The service gives grep and session file scans a separate reader with a bounded queue. The stdio server gives scans and possible Decision reviews separate workers with up to eight waiting calls each. Ticket-only lookups and other ineligible requests bypass both queues. Match replies by JSON-RPC ID because a later lookup may finish first. Scans read disjoint ranges of unit IDs and retain the highest-priority rows in display order. Limits affect returned rows only. Counts still include every visible match.

Send `notifications/cancelled` with the original `requestId` to drop a queued or running grep. The reader checks between batches of work. A disconnected client can also release its scan when the local socket reports disconnection. Writes always finish or roll back through the collector.

Stop the service and wait for exit before backing up. Preserve `whisker.duckdb.wal` for recovery of committed changes after an abrupt stop. Startup waits for transient standalone reads. A disconnected client never automatically replays an operation after sending it.

File ingestion checks path, scope and exclusions first. Unix file identity includes size, modification time, device, inode and status change time. Changed metadata prompts a source SHA-256 check. Matching bytes retain the document version and extracted text. Growing plain session logs verify their prior prefix before appending. Changed compressed logs are reparsed. Transferred logs reuse prior sizes and microsecond timestamps. Empty and truncated logs are remembered until they change again.

Chinese indexing separates Han text from adjoining identifiers before applying the 96-byte Latin token limit. The [Han tokenizer](../crates/core/src/lexical/han.rs) stores single characters and overlapping pairs as integer keys in [han_postings](../crates/core/src/han.sql) in the same DuckDB file. Each character takes 21 bits. Queries split around common question words and downweight isolated characters. English length statistics exclude the extra keys.

Unquoted queries fold common traditional forms using the OpenCC character table embedded by [zhhz](https://docs.rs/zhhz/0.8.2/zhhz/). This can conflate different meanings. It does not translate terms across languages or regions. A quoted phrase containing Han text must occur verbatim within one retained field, including punctuation and script. Results preserve original UTF-8 offsets. A phrase across two stored chunks can be missed.

For an older native database, `index upgrade` reads active units and adds the Han table and missing Latin keys for mixed text in one transaction. It keeps the database file, source IDs, versions, original files and English postings. Reads continue on the previous generation until commit. `index status --json` reports `index.han`. Repeating a completed upgrade adds nothing. MCP never starts a migration. Use the new writer after upgrading. An older writer cannot maintain the Han table.

The index batches postings in term order. English Snowball stems cover inflections. Each distinct keyword contributes once to coverage. Rare terms and identifiers such as `parseHTTPResponse` carry extra weight. BM25, headings and roles break coverage ties. Quoted phrases must occur in a single passage or entry. Use fixed-text grep for exact punctuation.

For one query, `library_search` and `session_search` report weighted term coverage from 0 to 1 in `score`. For unquoted Chinese, adjacent matches can cover both characters of a missing pair. The pair still contributes to ranking when present. `missing` reports uncovered stretches of the question, so a result can be complete with a score below 1. This measures the indexed passage including applicable headings and titles, which can exceed the visible excerpt. With alternative queries, `score` is the reciprocal rank fusion score and `matched_queries` identifies contributing queries. Default session results allow three hits per session. A partial match can still be unrelated, especially if a question asks for information absent from the collection.

For ranked results, copies with the same version hash, byte count and chunk count share a slot per passage. Filters and scoring apply first so a title can select a particular copy. Catalog and grep retain all visible paths.

A read that exhausts its text budget returns `next`. Supply that value as `from` and pass `next_offset` as `offset` if present. Use the document version returned in `docs` when reading after an update.

For listings, pass `next` as `after` with the same filters. You may change `limit`. Newly collected sessions appear on a fresh listing. The reader keeps recent session orders across syncs, capped at 64 lists and 131,072 IDs in total. Each list can hold up to 32,768 IDs. It rechecks visibility on every page. If the order cannot be recovered after eviction or restart, begin a fresh listing. Codex attachment and voice titles use the underlying request when available. Stored entries stay intact.

With `library_catalog` and `count_by` set to `folder` or `both`, `limit` applies to folder groups (default 50). Long paths can shorten the page to keep the folder map near 12 KiB. Check `total_folders`, `truncated` and `next`. Both `count` and any `by_kind` totals cover the whole selection.

## One-call retrieval

[Pi Codemode](https://docs.earendil.com/pi/latest/codemode) runs a script and passes its output to the model. [Pi's MCP adapter](https://docs.earendil.com/pi/latest/mcp) supplies the complete tool result to that script. The [example](../README.md#one-call-from-pi) needs one script and one nested `tools/call`. Its server description advertises the entry point before connection. A successful call provides identical data as `structuredContent` and JSON in `content[0].text`. Check `isError` before using it. The script returns only one copy.

[Retrieval](../crates/core/src/query/retrieve.rs) refreshes the reader once. Each corpus ranks its own visible candidates. A [moving window](../crates/core/src/lexical/window.rs) compares weighted term coverage in retained text across both corpora, preferring exact forms over shared stems and shorter spans on ties. Generated summaries, tool inventories and assistant reports that reproduce query arguments receive lower priority. For questions about reasons, a related user exchange can follow the strongest evidence. Headings alone cannot establish a match. Quoted words must occur in order. Words containing digits, underscores, plus or hash signs act as required keys after normalization. A specific issue number also has to appear in the quote. Equally complete matches from both collections go near the top. Identical excerpts with the same context collapse after whitespace and case normalization.

- `corpus` accepts `all`, `library` or `sessions`. The default searches visible documents and main-session dialogue, excluding automated notices. `project` limits both collections. `role`, `harness`, `subagents`, `since` and `until` imply sessions only. Set `subagents: true` to include child sessions. Child hits carry `subagent: true` and, when known, `parent`. Use `include_notices: true` for dialogue and reports received in a parent session, or `role: "all"` for tools as well. Both select sessions only. Check `searched.subagents` and `searched.notices` for the applied scope. `except_session` skips the specified session.
- `session` accepts an indexed ID or an unambiguous native ID. MCP `cwd` selects a directory tree by absolute path and conflicts with `project`. Both filters narrow the search to sessions and intersect with all other filters. Selecting an ID still requires `subagents: true` for a child. The CLI global `--cwd` sets working directory context. Use `--project` to search that project.
- `generation` identifies the published snapshot. `searched` counts sources in scope. `synced` is the session sync timestamp when available. Document quotes use `doc`, `chunk` and a half-open UTF-8 byte range `[start,end)`. `docs` supplies the source and `version`. Session quotes use `session`, `at`, `offset`, `who` and `time`. Optional `context` entries share the session and respect all filters.
- The reader can skip up to eight intervening tool events to find adjacent dialogue. It looks for common English and Chinese correction cues in the following user message. This heuristic can miss later decisions. Compare speakers, dates and current sources before acting.
- For Chinese questions, a nearby list or related passage can complete a rule. At most one supporting quote may follow an error identifier or alternate wording already visible in a top quote. `related_by` gives the shared text. The second passage must also match the original query in the same document.
- `coverage` describes the first quote. `all_terms` means the quote covers all retained query terms, including Han characters covered by overlapping pairs. `partial` lists the `missing` terms. `none` means no eligible quote survived the bounded search. `budget` means the first result could not fit. These values do not establish factual accuracy or exhaustiveness.
- `limit` defaults to six passages. `max_bytes` defaults to 4096 UTF-8 bytes for the compact JSON object including locators and context, excluding the transport wrapper and pi's script header. `budget_limited` signals omitted material due to this cap. Use the separate restricted session analysis tool for metadata queries.

## Session evidence experiments

The CLI and standard MCP profile leave these options off by default. They share one read snapshot and keep existing project, time, role and source filters. A call can combine them. Nothing is written to the collection. Quoted bytes belong to retained entries and remain subject to their original redaction and clipping.

- `evidence` adds separately located quotes under a session hit's `context`. A `relation` such as `possible_answer` or `possible_change` describes a candidate connection. Check its actual scope before treating a decision as superseded. The parent supplies the session ID. Each quote has its own `at`, UTF-8 `offset`, `who` and `time`. A change in the same entry can share `at` with the hit. The first two hits may also bring back a later question and short answer for a matching user request. That search checks up to 96 short dialogue entries in the next 384 positions. It can miss a paraphrase or associate a nearby topic incorrectly.
- `context_limited` means the group did not fit the byte budget. Where space permits, `context_at` lists the positions to inspect with `session_read`. A `cut` value of `retained` means the entry itself was clipped during collection. Reading it again cannot recover missing original text.
- `windows` considers additional session candidates before choosing quotations. It scores overlapping pairs of paragraphs and uses sentence groups for long prose. Short messages still compete. Each message counts once in term statistics. The ordinary window pass examines up to 512 lexical candidates. Temporal expansion may probe 16 more within the same 2 MiB scoring budget. `window_limited` reports a bound reached. The pass is approximate. It uses no new tables, backfill, cloud service or persistent scores.
- `rephrase` supplies a second wording for sessions only. The original results take priority. Additional groups are marked `via: "rephrase"`. If the first quote came from that route, `coverage_query: "rephrase"` identifies the wording used for `coverage` and `missing`. A full first page can leave no room. The original question cannot contain required terms such as numbers, underscores or quoted phrases when using this option. Library-only calls reject it.

Run [the evidence benchmark](../scripts/bench-evidence.py) against a release binary. It uses temporary collections and compares the actual MCP output on [mixed topics](../evals/dialogue/topics.json), [40 short replies](../evals/dialogue/replies.jsonl) and nine long-message challenges. The scripted reader makes at most one additional read on incomplete reply cases. Its byte totals include one compact JSON result per call. These synthetic cases measure evidence retention and give no estimate of real task success or model token savings.

```sh
python3 -I -B scripts/bench-evidence.py --binary target/release/agent-whisker
```

### Candidate selection and cost

For a given snapshot the pipeline separates four decisions. A wider search can improve recall even when the previous response had space left.

| Stage | Model | Invariant |
| --- | --- | --- |
| [Posting lookup](../crates/core/src/query/rank/cache.rs) | One source occupies a contiguous interval of unit IDs. A cold lookup can push that interval into DuckDB. A cached global posting list is sliced by two binary searches. | A scoped list never serves a broader query. Each posting still passes the visibility and time filters. |
| [Ranking](../crates/core/src/query/rank.rs) | Score each lexical match once. Apply phrase checks before counting its position in the capped shortlist and the wider window pass. Reuse the located ranges during reranking. | The ordinary shortlist and its reciprocal positions remain independent of additional probes. |
| [Conversation history](../crates/core/src/query/retrieve/timeline.rs) | Represent different stages in turn, including changes, direct requests, outcomes, other statements, the first request and side topics. | Additional candidates must be full matches in the same main conversation. A conflicting ticket, clipped body or notice cannot supply an extra anchor. |
| [Selection](../crates/core/src/query/retrieve/packing.rs) | Maximize the evidence score over intact groups, subject to both group count and serialized byte cost. | The initial hit and already visible direct exchanges and corrections remain protected. |

The reader evicts least recently used lists to stay within 500,000 postings and 2,048 keys. Generation or database identity changes invalidate this cache. The window map lives for one query only. A first global search following a scoped search may still have to read the global index.

Window expansion applies to `balanced` and `compact` with evidence and windows enabled, main dialogue only, and room for at least two hits. A single term needs a session filter or a mandatory key. For unquoted queries with a single conversation in the ranked tail, sample from both ends of strata defined by speaker, matched terms and lexical score. Up to 16 additional rows can compete for secondary positions. `window_limited` remains set when the ordinary scan overflows. The scan is approximate. A broad query that spans distinct ticket identifiers skips the timeline. Repeated assistant templates with changing counters are weak evidence of an outcome. Template normalization affects selection only. No retained text is rewritten or deleted.

[The long-session benchmark](../scripts/bench-recall.py) reports complete citations, losses from previously complete cases, and an upper bound from the number of distinct required blocks plus the pinned first block. This bound ignores byte cost. [The cost benchmark](../scripts/bench-paths.py) runs old, new, new and old services against one synthetic database and checks result equality except for sync and generation metadata. Pass the previous binary with `--baseline`. Both scripts use the offline `evidence` profile and synthetic data.

```sh
new=target/release/agent-whisker
python3 -I -B scripts/bench-recall.py --binary "$new" --baseline "$OLD"
python3 -I -B scripts/bench-recall.py --binary "$new" --baseline "$OLD" --long --seed 921
python3 -I -B scripts/bench-recall.py --binary "$new" --baseline "$OLD" --transfer --seed 5017
python3 -I -B scripts/bench-paths.py --binary "$new" --baseline "$OLD" --repeats 48
```

### Fitting evidence into a byte budget

`packing` accepts `ranked` (CLI and standard MCP), `balanced` (evidence and Decision profiles) or `compact` (explicit). The latter two imply `evidence: true`. Setting `evidence: false` alone restores ranked selection. Balanced changes the selection only for a higher evidence score under byte or candidate pressure. Compact also tries to shorten an uncapped result. Unresolved exchanges retain balanced context. `budget_limited` describes byte pressure, so a compact result may omit material without this flag.

The [selector](../crates/core/src/query/retrieve/packing.rs) uses up to 12 groups from the same snapshot even if the caller asks for fewer. It requires a single main conversation and a full-term first hit with its context intact. Mixed sources, notices and child hits retain ranked selection. The first group, identified corrections and direct exchanges already shown intact remain fixed. The search considers every feasible subset that respects both `limit` and `max_bytes` and includes the anchor (at most 2,048 combinations). Costs include escaped UTF-8 JSON, delimiters and metadata. Retained groups keep their relative order and original byte offsets. Additional candidates can occupy secondary slots.

The score prioritizes recent changes, direct exchanges, additional changes and reports following the answer and changes. English stems and Chinese pairs help distinguish side questions. Balanced breaks evidence ties by original rank weight, compact by fewer bytes. These are heuristics. Adjacent tasks can share vocabulary and a status message need not be a test result. Exact optimization of this score does not guarantee that the answer is correct. Review and rephrasing can still affect the final packet.

[Offline comparisons](../scripts/bench-packing.py) hold the first quote, candidate width and excerpt sizes fixed. A second enumeration uses labels after retrieval to find the minimum bytes that cover every required entry. The normal score ignores edge whitespace and checks each returned byte against the source. Use `--strict` to require edge whitespace too. `--iterations` exercises retries, reversals and unfinished work. `--stress` changes order, lengths and formatting and uses a session filter instead of ticket IDs. These synthetic variants reuse topics.

```sh
python3 -I -B scripts/bench-packing.py --binary target/release/agent-whisker
python3 -I -B scripts/bench-packing.py --binary target/release/agent-whisker --iterations
python3 -I -B scripts/bench-packing.py --binary target/release/agent-whisker --stress
```

The optional [offline scoring experiment](../scripts/bench-semantic.py) reads only its fixed synthetic data and local model files. To reproduce it in a separate environment use NumPy, ONNX Runtime and tokenizers 0.22.2. Put `tokenizer.json` and either `model.onnx` or `model_qint8_avx512_vnni.onnx` from the [pinned multilingual-e5-small export](https://huggingface.co/intfloat/multilingual-e5-small/tree/614241f622f53c4eeff9890bdc4f31cfecc418b3) in one directory. The script verifies their hashes. It compares independently embedded utterances, turns and human-written alternatives, then tries one versus two questions for line selection. It does not run Spotlight. Human alternatives were written with the topic in view.

```sh
python3 -I -B scripts/bench-semantic.py --binary target/release/agent-whisker --model-dir "$MODEL_DIR" --precision fp32
```

## Decision gateway

Set `AGENT_WHISKER_MCP_PROFILE` on the stdio process. The default `standard` profile keeps the original offline behavior. The `evidence` and `decision` profiles default to `windows=true`, `evidence=true` and `packing=balanced`, all overridable. Set `AGENT_WHISKER_MCP_LABEL` to identify a collection in tool descriptions and pin its path with `--home /absolute/path mcp`. Reconnect after changes.

The `decision` profile enables review by default for `retrieve`. **Topics and questions may contain personal information.** Use `decision: false` to stay offline. Configure the gateway in the MCP process environment. Tool arguments cannot override the endpoint, model or credentials. CLI searches, collection and other tools stay offline.

| Variable | Meaning |
| --- | --- |
| `AGENT_WHISKER_DECISION_URL` | Full POST endpoint. Use HTTPS, or HTTP on literal `127.0.0.1` or `[::1]`. No user info, query, fragment or redirects. |
| `AGENT_WHISKER_DECISION_MODEL` | Model or route ID accepted by the gateway. Neither the URL nor the model has a built-in value. Missing either preserves local results. |
| `AGENT_WHISKER_DECISION_API_KEY` | Optional Bearer token supplied to the server process. |
| `AGENT_WHISKER_DECISION_PROTOCOL` | `systemone` (default) uses `state`. `decisions` uses `input`. Both require keyed choice questions. |
| `AGENT_WHISKER_DECISION_CACHE_SECS` | Defaults to 0 so route changes take effect on the next request. A fixed model can use 1–60 seconds. |

The JSON object contains `model`, the text field and a `questions` map. Each question (`q1`, etc.) supplies `type: choice`, `instructions` and `criteria`. Multiple candidates add `pick`. The response needs an `answers` map with the same keys. Each answer has `type: choice`, its selected `choice` and `probabilities` for every label. The gateway can omit `model` or report the resolved model ID. Chat completions and list-style responses need an adapter. The old `jev` profile name is a compatibility alias. Migrate to `decision` and supply a gateway. Old provider keys and configuration files are ignored. Older clients can still disable review with `jev: false`.

1. Only a complete leading user hit in main dialogue qualifies. Rephrasing, notices, child sessions, explicit non-dialogue roles, disabled evidence and library-only searches skip review. The read transaction returns a local packet and candidate pairs from the same source, generation and time range. For bilingual speech JSON a uniquely locatable final Chinese subtitle can serve as the question. Its byte offset points into the original record.
2. The stdio process strips ticket numbers from the query and filters obvious secrets, paths and identifiers. This is an incomplete safeguard. One request contains the remaining topic (up to 96 UTF-8 bytes) and one to six short questions (up to 240 bytes each). User replies, original request records, session IDs, filenames from the index, tools and document bodies stay local. A question may repeat private details. The database transaction ends before any network wait.
3. The configured model classifies each question. Multiple options also get a single choice including “none” in the same request. The best same-action probability must reach 0.60, the runner-up must be below 0.60 and trail by at least 0.15. A multiple-choice selection must agree and reach 0.80. These are experimental cutoffs. A changed action can still fool the model. Never infer authorization from history.
4. A match inserts two retained quotes together within the original byte limit. `decision` reports `matched`, `abstained` or `unavailable` when space permits. Abstention can remove a weak lexical link. A missing gateway, malformed reply or network failure preserves the local result. The HTTP timeout is 1.8 seconds with a 32 KiB response limit. Optional caching reuses up to 16 valid selections or abstentions per connection, keyed by a digest of generation, session, position and request. No scores or summaries are written to disk.

Run `python3 -I -B scripts/bench-decision.py --nana` for an offline fallback test. Add `--live` and configure the gateway via environment or `--url` and `--model` to send synthetic topics and questions. Omit `--nana` for Claude logs or include it for Codex bilingual speech. `--transfer` varies languages and candidate counts on a separate fixture. The benchmark uses a temporary collection and checks quotes against the fixture and `session_read`.

## Tracing user corrections

`trace: true` on `retrieve` implies `evidence` and requires main dialogue. It excludes rephrasing, notices, child sessions and library-only queries. When the first hit covers all terms, up to three selected direct exchanges each get a 24-position lookahead. Each `revisions` array contains up to three short user quotes starting with explicit correction cues. `revises_at` points to the preceding answer or correction in the same session. `possible_revision` indicates a tentative link. A new question, ordinary user turn, visible topic switch or scope boundary stops the chain. The original answer stays in place. `trace_limited` marks byte pressure when it fits. Distant candidate pairs are excluded.

## Session analysis

`session_tools`, `session_files`, `session_failures` and `session_sql` apply visibility in the same read transaction as the query. Filters include `harness`, `session`, `parent`, `except_session`, `cwd` or `project`, `subagents`, `since` and `until`. By default all enabled harnesses and child sessions are included. Times include the lower bound and exclude the upper bound. The sessions view uses overlapping sessions. Other views and failure context use event times.

All four MCP tools return the same JSON object in `structuredContent` and the text payload. Use one copy. The first three tools filter with `tool` by exact name, ignoring case. They default to 20 rows and allow 100. Pass `next_skip` as `skip` to continue. Check `generation` and restart if a refresh moved the page. Calls and failures are newest first, files oldest first. Failures include the next three visible entries by default. Set `context` to 0 through 5. In `session_read`, use `call_at` to check arguments or `failure_at` for the error.

Pass `trace: true` to `session_failures` or run `agent-whisker sessions failures --trace --json`. Pair calls by unique ID within the session and inspect up to 64 positions on either side of the failure in the same turn. A retry needs the same complete retained request and path/action set. `attempts` and `changes` contain up to six entries each. `same_path` denotes path overlap. `intervening` marks file actions when the original has no structured path. `retry_returned` means the retry returned without a recorded error. `failed_again` reports a later failure. `no_retry_observed` applies only within this window. `inconclusive` and `unlinked` indicate insufficient evidence. Verify the fix independently. The [paging benchmark](../scripts/bench-failures.py) takes `--baseline` and `--binary` to check ordinary rows and retry positions.

Paths resolve against the working directory at the call. Relative query paths resolve against today's working directory. Neither follows symlinks. Extraction recognizes explicit path arguments and patch headers for adds, edits, moves and deletes, up to 256 path and action pairs per call. Use the `file` filter in `session_search` for textual mentions. New logs yield paths before clipping. Ordinary result bodies stay out of the index. A `returned` call has a response with no recorded error, `failed` has an explicit error, `unknown` lacks evidence and `ambiguous` has duplicate IDs. Requests cannot prove that files changed.

`index upgrade` builds the [tool tables](../crates/core/src/activity.sql) from retained text. `sessions link-tools` checks sessions with no provider call IDs. It compares the path, file stamp and session identity, then checks every tool ordinal, kind, time and body. Some 0.3 imports kept extra web results. If their ordinals differ, only complete records with a unique match on time, kind and exact text in both histories can recover an ID. Duplicate keys stay unlinked. Only tool metadata changes. Missing, clipped or differently formatted histories may remain unlinked. Documents and stored text stay intact. Check `index.activity` in `index status --json`.

### Read-only SQL

Use `sessions sql 'SELECT …'` on the CLI or `session_sql({sql: "SELECT …"})` in MCP. All views include `session`, `harness` and `cwd`. Positions start at zero. Times use Unix milliseconds.

| View | Additional columns |
| --- | --- |
| `sessions` | `native_id`, `subagent`, `parent`, `first_ms`, `last_ms`, `entries` |
| `messages` | `at`, `ts_ms`, `role`, `origin`, `clipped`, `bytes` |
| `tool_calls`, `failures` | `at`, `ts_ms`, `tool`, `call_id`, `status`, `call_at`, `failure_at`, `result_ms` |
| `file_history` | `tool_calls` + `file_path`, `action` |

Try `SELECT * FROM tool_calls LIMIT 1` to inspect columns. One view supports column lists, `*`, `AS`, `count` (including `count(DISTINCT session)`), `min`, `max`, `sum`, `avg`, `WHERE` comparisons and `IS [NOT] NULL`, `AND`, `GROUP BY`, `ORDER BY` and `LIMIT`. Literals may be integers, booleans or single-quoted strings. The limits are 16 expressions, 16 comparisons, 8 grouping columns and 8 sort columns. Default 100 rows, maximum 200. Narrow the scope if `truncated` is true. The row budget is 64 KiB. The reader requests an interrupt after five seconds.

The [parser](../crates/core/src/query/analysis/select.rs) compiles allowed forms and binds literal values as parameters. The submitted string never reaches DuckDB as executable SQL. Joins, subqueries, scripts, arbitrary functions, writes, internal tables, raw bodies and file access are unavailable. These calls use the separate scan queue.

## Session backups

Only the CLI can run `sessions archive` and `sessions restore`. Backups capture available original indexed logs and known descendants. Separate attachments, project workspaces, unindexed client state and unrelated databases are outside the bundle. For Antigravity the original is the supplied JSONL. Restore produces original files and rebuilds searchable records. It never launches a client or resumes a task.

The [format](../crates/core/src/ingest/backup.rs) uses a versioned zstd stream with relative names, session identity, lengths, modification times, original bytes and a SHA-256 checksum. Checksum verification detects corruption but does not authenticate the sender. Limits are 100,000 files, 4 GiB per file and 64 GiB in total. The usual parsing limits apply during restore. The output parent must exist. Validation and path checks run in private staging, and all rows are indexed in one transaction. Conflicts, damaged input, disabled harnesses and forgotten IDs abort restore. A crash between publishing files and committing the database could leave a standalone log directory. Inspect it before retrying.

## Collection limits

- Native log sources use `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR` and `DSH_HOME`. A directory override targets one harness. Antigravity accepts one exported JSONL file per session with `session`, `cwd`, `timestamp`, `role` and `text` fields. Native Antigravity databases are outside this reader.
- A message keeps up to 32 KiB, a summary 64 KiB and a tool call or recorded failure 2 KiB. Known token shapes are masked before clipping. Successful tool output and reasoning blocks are omitted. Statistics count the events that survived collection. Day buckets are UTC. Date-only filters use local midnight.
- Path scopes filter retrieval. The operating system controls access to the database. A removed document remains restorable. `sessions forget ID --yes` removes the retained session and its direct children and records exclusions for subsequent syncs. Neither operation securely erases old disk blocks or backups.
- `sessions wait` observes committed updates. Run `service run` or sync in another process. The MCP server advertises its tools without a separate prompt hook.

## What fits in one answer

The [benchmark](../scripts/bench-native.py) uses 61 [frozen questions](../evals/library/README.md) over seven documents. Each question gets one call per tool with default options. A hit requires the entire expected quotation from the correct source in the returned text. Every `retrieve` range is checked byte for byte. Mean sizes count one compact JSON copy and depend on path length.

| Query | Earlier `retrieve` anywhere | `library_search` anywhere | `retrieve` first | `retrieve` anywhere | Mean `retrieve` bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chinese | 4/30 | 27/30 | 24/30 | 30/30 | 3,068 |
| Mixed | 9/13 | 9/13 | 8/13 | 13/13 | 3,223 |
| English | 17/18 | 15/18 | 11/18 | 17/18 | 2,487 |

The earlier binary was `ef299fe`. In development, precise Jieba segmentation returned 28/30 complete Chinese quotations. Overlapping pairs alone returned 27/30. The final approach combines pairs with question boundaries and evidence windows. It uses no segmentation model. Passage overlap at ranks 1/3/8 for `library_search` was 27/28/30 in Chinese, 8/11/11 mixed and 11/13/17 in English. Both Rust builds missed `q32`, an English query with Chinese evidence.

The [24 synthetic dialogue cases](../evals/dialogue/zh.jsonl) put each answer beside a competing message. All 24 expected sessions ranked first, with no explicitly excluded distractors. The benchmark verifies session offsets. These are development fixtures, so scores do not estimate recall on other collections.

The [offline pi test](../scripts/check-native-pi.mjs) uses pi 1.12.0, its real QuickJS worker and a scripted provider. Each of the English and mixed requests used one nested MCP call to retrieve a document and a corrected exchange. Autonomous tool selection is outside this test.

```sh
PI_PKG_DIR=/path/to/pi-coding-agent node scripts/check-native-pi.mjs
```

## Measurements

One Apple Silicon Mac, release build, persistent stdio MCP and local service. Each language used a separate temporary home with 100,000 short entries in 250 synthetic logs. The first pass covers 20 distinct topics after identifier searches. The second repeats those topics on the same connection. Times measure `retrieve` in milliseconds, excluding pi and model generation.

| Corpus | Initial sync | Unchanged sync | First pass p50 / p95 | Repeat p50 / p95 | Identifier first hits |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chinese | 1,643 | 29 | 5.00 / 6.00 | 1.80 / 2.13 | 40/40 |
| English | 717 | 27 | 4.42 / 5.38 | 1.78 / 1.99 | 40/40 |

Appending one entry to a 24,000-entry log took 39 ms median over ten runs. A large collection with long passages and frequent terms can take substantially longer. For the archived Node comparison, add `--legacy` with its dependencies installed.

```sh
cargo build --release --locked
python3 -I -B scripts/bench-native.py --library-only
python3 -I -B scripts/bench-native.py --chinese-logs
```
