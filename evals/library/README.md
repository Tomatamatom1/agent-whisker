# Library search evaluation

English · [简体中文](README.zh-CN.md)

Run from the repository root. The [benchmark](../../scripts/bench-native.py) creates temporary homes, ingests the fixtures and calls the native stdio MCP server. On Unix it starts a private collector. It does not read the user's collection.

```sh
cargo build --release --locked
python3 -I -B scripts/bench-native.py --library-only
python3 -I -B scripts/bench-native.py --chinese-logs
```

## Frozen library

[Seven documents](corpus/) were copied from the project specifications on 2026-11-23. Keep them unchanged. The [questions](questions.jsonl) contain 61 queries and 66 evidence references written before the original benchmark. Each reference names a source and a string occurring exactly once in that source. Any listed reference can satisfy the question.

| Language | Keywords | Questions | Total |
| --- | ---: | ---: | ---: |
| Chinese | 16 | 14 | 30 |
| Mixed | 6 | 7 | 13 |
| English | 14 | 4 | 18 |

- `passages` measures whether a `library_search` chunk overlaps the expected byte range in the correct file. Counts are cumulative at ranks 1, 3 and 8. `mrr8` averages reciprocal ranks with zero for a miss.
- `visible_evidence` calls `library_search` and `retrieve` separately using defaults. It requires the entire expected string in the visible quote from the correct file. All document quotes from `retrieve` must match the original UTF-8 byte ranges. `mean_bytes` counts the compact JSON response once.
- [baseline.json](baseline.json) contains the archived Node passage results. Its [original instructions](../../archive/node-0.3/evals/library/README.md) apply to that version. See [native measurements](../../docs/native.md#what-fits-in-one-answer) for current results.

## Dialogue and timing

Without `--library-only`, the runner also imports [24 synthetic Chinese and mixed cases](../dialogue/zh.jsonl). Each answer and distractor gets a separate session. The test checks the returned session IDs, offsets and quoted literals. `forbidden` counts specifically excluded distractors. A query has a 1,536-byte response budget.

Timing uses 250 generated English logs by default. `--chinese-logs` adds a separate Chinese collection. Each log has 400 entries. A topic's first pass and repeat share a connection. The results describe these fixtures and can vary with hardware and cache state.
