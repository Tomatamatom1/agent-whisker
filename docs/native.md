# Native design and checks

[Quick start](../README.md#quick-start) · English · [简体中文](native.zh-CN.md)

Rust owns the English retrieval path from ingestion to the CLI and MCP responses. DuckDB is the sole storage and query engine. The binary runs without Node, an extension download or a model server. The [Node architecture](../archive/node-0.3/docs/architecture.md) documents the older distribution.

## Boundaries

The design borrows three practices from Nana. A feature has one responsible module. State and resources have a lifetime only where they exist. Tests exercise a public operation and measure the outcome that matters to the caller.

| Responsibility | Owner | Observable contract |
| --- | --- | --- |
| Launch arguments and protocol | [CLI](../crates/cli/src/commands.rs), [stdio](../crates/cli/src/mcp.rs) | Both use [the same tool definitions](../crates/core/src/tools.rs). A bad line or argument fails one call. A frame may contain up to 1 MiB. |
| Text conversion | [Converters](../crates/cli/src/convert.rs) | Input comes over stdin. Each process gets its own working directory, a restricted environment, a 60 second limit and a 64 MiB output budget. |
| English terms | [Tokenizer](../crates/core/src/english.rs) | Index and query use the same normalization and stemming. Quoted phrases are checked on retained text. |
| Session collection | [Discovery](../crates/core/src/ingest/sync.rs), [parsers](../crates/core/src/sessions.rs) | Skip unchanged files. A plain log resumes only after its saved prefix matches. A shorter parse or a different native ID leaves the earlier session readable. |
| Transactions | [Local service](../crates/cli/src/local.rs), [store](../crates/core/src/store.rs) | The collector serializes scheduled and manual writes. Each read checks the generation in its transaction. |
| Ranking and visibility | [Selection](../crates/core/src/query.rs), [ranking](../crates/core/src/query/rank.rs) | Apply scope, time, role and program filters before cutting off candidates. Only the current generation owns cached posting lists. |

## Storage and reads

`whisker.duckdb` holds source metadata, document versions, session entries, project roots, exclusions, forgotten-session markers and the inverted index. [Schema](../crates/core/src/schema.sql). A unit key combines a source slot with a zero-based ordinal. Callers use document or session IDs. `index repair` rebuilds postings but cannot recover lost source rows. Keep a backup of the database.

Initialization creates the database once. Following [DuckDB's process concurrency model](https://www.duckdb.org/docs/current/connect/concurrency), `service run` owns the read-write database on Unix. Clients send typed operations over the private `run/db.sock` socket with mode 0600. Only the CLI submits writes. Reads use a separate connection and check the generation in the transaction that fetches the text. Each commit updates data and generation in place. Failed transactions roll back. Idle clients hold no database lock. Standalone commands also work when the service is off.

The service gives grep and session file scans a separate reader with a bounded queue. The stdio server also separates scans from ordinary requests. Match replies by JSON-RPC ID because a later lookup may finish first. Scans read disjoint ranges of unit IDs and retain the highest-priority rows in display order. Limits affect returned rows only. Counts still include every visible match.

Send `notifications/cancelled` with the original `requestId` to drop a queued or running grep. The reader checks between batches of work. A disconnected client can also release its scan when the local socket reports disconnection. Writes always finish or roll back through the collector.

Stop the service and wait for exit before backing up. Preserve `whisker.duckdb.wal` for recovery of committed changes after an abrupt stop. Startup waits for transient standalone reads. A disconnected client never automatically replays an operation after sending it.

File ingestion checks path, scope and exclusions first. Unix file identity includes size, modification time, device, inode and status change time. Changed metadata prompts a source SHA-256 check. Matching bytes retain the document version and extracted text. Growing plain session logs verify their prior prefix before appending. Changed compressed logs are reparsed. Transferred logs reuse prior sizes and microsecond timestamps. Empty and truncated logs are remembered until they change again.

The index batches postings in term order. English Snowball stems cover inflections. Each distinct keyword contributes once to coverage. Rare terms and identifiers such as `parseHTTPResponse` carry extra weight. BM25, headings and roles break coverage ties. Quoted phrases must occur in a single passage or entry. Use fixed-text grep for exact punctuation.

For one query, `library_search` and `session_search` report weighted term coverage from 0 to 1 in `score`. A partial hit lists its `missing` words. This measures the indexed passage including applicable headings and titles, which can exceed the visible excerpt. With alternative queries, `score` is the reciprocal rank fusion score and `matched_queries` identifies contributing queries. Default session results allow three hits per session. A partial match can still be unrelated, especially if a question asks for information absent from the collection.

For ranked results, copies with the same version hash, byte count and chunk count share a slot per passage. Filters and scoring apply first so a title can select a particular copy. Catalog and grep retain all visible paths.

A read that exhausts its text budget returns `next`. Supply that value as `from` and pass `next_offset` as `offset` if present. Use the document version returned in `docs` when reading after an update.

For listings, pass `next` as `after` with the same filters. You may change `limit`. Newly collected sessions appear on a fresh listing. The reader keeps recent session orders across syncs, capped at 64 lists and 131,072 IDs in total. Each list can hold up to 32,768 IDs. It rechecks visibility on every page. If the order cannot be recovered after eviction or restart, begin a fresh listing. Codex attachment and voice titles use the underlying request when available. Stored entries stay intact.

With `library_catalog` and `count_by` set to `folder` or `both`, `limit` applies to folder groups (default 50). Long paths can shorten the page to keep the folder map near 12 KiB. Check `total_folders`, `truncated` and `next`. Both `count` and any `by_kind` totals cover the whole selection.

## One-call retrieval

[Pi Codemode](https://docs.earendil.com/pi/latest/codemode) runs a script and passes its output to the model. [Pi's MCP adapter](https://docs.earendil.com/pi/latest/mcp) supplies the complete tool result to that script. The [example](../README.md#one-call-from-pi) needs one script and one nested `tools/call`. Its server description advertises the entry point before connection. A successful call provides identical data as `structuredContent` and JSON in `content[0].text`. Check `isError` before using it. The script returns only one copy.

[Retrieval](../crates/core/src/query/retrieve.rs) refreshes the reader once. Each corpus ranks its own visible candidates. A [moving window](../crates/core/src/english/window.rs) compares weighted term coverage in retained text across both corpora, preferring exact forms over shared stems and shorter spans on ties. Generated summaries, tool inventories and assistant reports that reproduce query arguments receive lower priority. For questions about reasons, a related user exchange can follow the strongest evidence. Headings alone cannot establish a match. Quoted words must occur in order. Words containing digits, underscores, plus or hash signs act as required keys after normalization. A specific issue number also has to appear in the quote. Equally complete matches from both collections go near the top. Identical excerpts with the same context collapse after whitespace and case normalization.

- `corpus` accepts `all`, `library` or `sessions`. The default searches visible documents and main-session dialogue, excluding automated notices. `project` limits both collections. `role`, `harness`, `subagents`, `since` and `until` imply sessions only. Set `subagents: true` to include child sessions. Child hits carry `subagent: true` and, when known, `parent`. Use `include_notices: true` for dialogue and reports received in a parent session, or `role: "all"` for tools as well. Both select sessions only. Check `searched.subagents` and `searched.notices` for the applied scope. `except_session` skips the specified session.
- `generation` identifies the published snapshot. `searched` counts sources in scope. `synced` is the session sync timestamp when available. Document quotes use `doc`, `chunk` and a half-open UTF-8 byte range `[start,end)`. `docs` supplies the source and `version`. Session quotes use `session`, `at`, `offset`, `who` and `time`. Optional `context` entries share the session and respect all filters.
- The reader can skip up to eight intervening tool events to find adjacent dialogue. It looks for common English correction cues in the following user message. This heuristic can miss later decisions. Compare speakers, dates and current sources before acting.
- `coverage` describes the first quote. `all_terms` means all normalized query terms are visible. `partial` lists the `missing` terms. `none` means no eligible quote survived the bounded search. `budget` means the first result could not fit. These values do not establish factual accuracy or exhaustiveness.
- `limit` defaults to six passages. `max_bytes` defaults to 4096 UTF-8 bytes for the compact JSON object including locators and context, excluding the transport wrapper and pi's script header. `budget_limited` signals omitted material due to this cap. The server exposes no script or SQL execution endpoint.

## Collection limits

- Native log sources use `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR` and `DSH_HOME`. A directory override targets one harness. Antigravity accepts one exported JSONL file per session with `session`, `cwd`, `timestamp`, `role` and `text` fields. Native Antigravity databases are outside this reader.
- A message keeps up to 32 KiB, a summary 64 KiB and a tool call or recorded failure 2 KiB. Known token shapes are masked before clipping. Successful tool output and reasoning blocks are omitted. Statistics count the events that survived collection. Day buckets are UTC. Date-only filters use local midnight.
- Path scopes filter retrieval. The operating system controls access to the database. A removed document remains restorable. `sessions forget ID --yes` removes the retained session and its direct children and records exclusions for subsequent syncs. Neither operation securely erases old disk blocks or backups.
- `sessions wait` observes committed updates. Run `service run` or sync in another process. The MCP server advertises its tools without a separate prompt hook.

## What fits in one answer

The [benchmark](../scripts/bench-native.py) sends each of the 18 frozen English questions once to each native tool with default options. A success requires the full expected quote from a matching source in the visible text. For `retrieve` the benchmark compares every byte range with the source file. Bytes count the JSON that the script returns once. File paths can change the total.

| Tool | First hit | Anywhere in reply | Mean bytes | Answered questions per KiB |
| --- | ---: | ---: | ---: | ---: |
| `library_search` | 10/18 | 15/18 | 5,388 | 0.158 |
| `retrieve` | 11/18 | 17/18 | 2,487 | 0.389 |

The new entry point recovered `q05` and `q57`. Both missed `q32`, an English question with Chinese evidence. On 100,000 synthetic session entries, 40 topic requests including repetitions took 2.78 ms median and 7.60 ms p95 over a persistent MCP connection. All 40 unique IDs ranked first. This excludes model generation and pi startup.

The [offline integration test](../scripts/check-native-pi.mjs) ran with pi 1.12.0 and its scripted provider. The real QuickJS worker and MCP client issued one nested request, read a document and a historical correction, and returned a single JSON object. Autonomous model tool selection and real-world answer quality remain unmeasured.

```sh
PI_PKG_DIR=/path/to/pi-coding-agent node scripts/check-native-pi.mjs
```

## Measurements

On one Apple Silicon Mac, release build, 250 generated Claude-style logs with 400 short entries each. The archived Node baseline and current Rust run use the same 100,000 generated entries in isolated temporary homes. Times are wall-clock milliseconds. The CLI row includes process launch. MCP rows use a persistent stdio connection, with the local service running for the Rust measurements. The topic and frequent-term workloads repeat phrases.

| Workload | Node 0.3 p50 / p95 | Rust p50 / p95 |
| --- | ---: | ---: |
| CLI, 10 identifier searches | 97.94 / 100.06 | 36.31 / 38.12 |
| MCP, 40 identifiers | 4.35 / 5.62 | 1.85 / 2.25 |
| MCP, 40 topic queries | 23.68 / 26.06 | 2.45 / 6.91 |
| MCP, 40 topics with a module name | 5.91 / 26.50 | 2.05 / 2.53 |
| MCP, 20 frequent terms | 262.85 / 528.12 | 5.49 / 15.47 |

Initial sync took 2,248 ms and 727 ms respectively. An unchanged scan took 124 ms and 31 ms. Both placed 40 of 40 exact identifiers first. Adding one entry to a 24,000-entry log took 41 ms median over ten native runs.

On the [frozen questions](../evals/library/README.md), the 18 English queries had 11 first-place hits, 13 in the first three and 17 in the first eight. The [recorded Node baseline](../evals/library/baseline.json) had 9, 13 and 17. Both missed `q32`. The corpus includes Chinese evidence. These small, fixed tests measure passage overlap and synthetic latency, with no estimate of real-user recall.

```sh
cargo build --release --locked
python3 -I -B scripts/bench-native.py --legacy
```

Omit `--legacy` to run the Rust measurements alone. The comparison requires the old Node dependencies. The data stays in temporary directories.
