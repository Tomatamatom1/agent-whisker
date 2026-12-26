# Native design and checks

[Quick start](../README.md#quick-start) · English · [简体中文](native.zh-CN.md)

Rust owns the English retrieval path from ingestion to the CLI and MCP responses. DuckDB is the sole storage and query engine. The binary runs without Node, an extension download or a model server. The [Node architecture](architecture.md) documents the older distribution.

## Boundaries

The design borrows three practices from Nana. A feature has one responsible module. State and resources have a lifetime only where they exist. Tests exercise a public operation and measure the outcome that matters to the caller.

| Responsibility | Owner | Observable contract |
| --- | --- | --- |
| Launch arguments and protocol | [CLI](../crates/cli/src/commands.rs), [stdio](../crates/cli/src/mcp.rs) | Both use [the same tool definitions](../crates/core/src/tools.rs). A bad line or argument fails one call. A frame may contain up to 1 MiB. |
| Text conversion | [Converters](../crates/cli/src/convert.rs) | Input comes over stdin. Each process gets its own working directory, a restricted environment, a 60 second limit and a 64 MiB output budget. |
| English terms | [Tokenizer](../crates/core/src/english.rs) | Index and query use the same normalization and stemming. Quoted phrases are checked on retained text. |
| Session collection | [Discovery](../crates/core/src/ingest/sync.rs), [parsers](../crates/core/src/sessions.rs) | Skip unchanged files. A plain log resumes only after its saved prefix matches. A shorter parse or a different native ID leaves the earlier session readable. |
| Publication | [Store](../crates/core/src/store.rs) | One writer prepares a private generation. Failed writes leave the last published generation readable. |
| Ranking and visibility | [Selection](../crates/core/src/query.rs), [ranking](../crates/core/src/query/rank.rs) | Apply scope, time, role and program filters before cutting off candidates. Only the current generation owns cached posting lists. |

## Storage and reads

`whisker.duckdb` holds source metadata, document versions, session entries, project roots, exclusions, forgotten-session markers and the inverted index. [Schema](../crates/core/src/schema.sql). A unit key combines a source slot with a zero-based ordinal. Callers use document or session IDs. `index repair` rebuilds postings but cannot recover lost source rows. Keep a backup of the database.

A sync compares file size and modification time, then checks the SHA-256 prefix of a growing uncompressed log. Compressed files are decoded in full when changed. If nothing changed, the scan ends before opening a writer. A changed collection requires enough disk for a working copy. The writer holds `writer.lock`, checkpoints and closes the copy, then publishes by rename. A reader can finish an in-flight request on the previous snapshot. Its next call refreshes the connection and drops the old term cache. Do not edit the published file with external SQL.

The index batches postings in term order. English Snowball stems cover inflections. The ranker prioritizes matched keyword count, uses BM25 with heading and role weights, then combines alternative queries with reciprocal rank fusion. Result count and excerpt bytes are independent. Default session results allow three hits per session. A quoted expression must occur inside one passage or entry. The fixed-text grep tools are useful for punctuation.

A read that exhausts its text budget returns `next`. Supply that value as `from` and pass `next_offset` as `offset` if present. Use the document version returned in `docs` when reading after an update. A search listing cursor expires when the collection changes.

## Collection limits

- Native log sources use `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR` and `DSH_HOME`. A directory override targets one harness. Antigravity accepts one exported JSONL file per session with `session`, `cwd`, `timestamp`, `role` and `text` fields. Native Antigravity databases are outside this reader.
- A message keeps up to 32 KiB, a summary 64 KiB and a tool call or recorded failure 2 KiB. Known token shapes are masked before clipping. Successful tool output and reasoning blocks are omitted. Statistics count the events that survived collection. Day buckets are UTC. Date-only filters use local midnight.
- Path scopes filter retrieval. The operating system controls access to the database. A removed document remains restorable. `sessions forget ID --yes` removes the retained session and its direct children and records exclusions for subsequent syncs. Neither operation securely erases old disk blocks or backups.
- `sessions wait` observes published updates. Start `service run` or sync in another process. The native hooks emit retrieval hints only. The older installer and terminal UI still belong to the Node edition.

## Measurements

On one Apple Silicon Mac, release build, 250 generated Claude-style logs with 400 short entries each. Each engine read the same 100,000 entries in its own temporary home. Times are wall-clock milliseconds. The CLI row includes process launch. MCP rows use a persistent stdio connection. The topic and frequent-term workloads repeat phrases.

| Workload | Node 0.3 p50 / p95 | Rust p50 / p95 |
| --- | ---: | ---: |
| CLI, 10 identifier searches | 121.74 / 128.39 | 27.62 / 28.64 |
| MCP, 40 identifiers | 5.53 / 6.60 | 1.46 / 1.79 |
| MCP, 40 topic queries | 25.36 / 28.07 | 1.30 / 5.88 |
| MCP, 40 topics with a module name | 6.31 / 26.49 | 1.33 / 1.62 |
| MCP, 20 frequent terms | 222.45 / 449.59 | 4.64 / 13.73 |

Initial sync took 2,352 ms and 712 ms respectively. An unchanged scan took 146 ms and 25 ms. Both placed 40 of 40 exact identifiers first. Adding one entry to a 24,000-entry log took 46 ms median over ten native runs.

On the [frozen questions](../evals/library/README.md), the 18 English queries had 11 first-place hits, 13 in the first three and 17 in the first eight. The [recorded Node baseline](../evals/library/baseline.json) had 9, 13 and 17. Both missed `q32`. The corpus includes Chinese evidence. These small, fixed tests measure passage overlap and synthetic latency, with no estimate of real-user recall.

```sh
cargo build --release --locked
python3 -I -B scripts/bench-native.py --legacy
```

Omit `--legacy` to run the Rust measurements alone. The comparison requires the old Node dependencies. The data stays in temporary directories.
