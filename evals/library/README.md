# Library search evaluation

This suite measures how well full-text library search (`store.search`) finds the passage that answers a question: for each question, does one of the returned chunks overlap the passage that holds the answer? Re-run it after changing tokenization, chunking or ranking and compare against the baseline.

## Layout

```
evals/library/
  README.md          this file
  corpus/            the corpus: seven Markdown files
  questions.jsonl    the questions, one per line
  baseline.json      baseline scores (written by `node scripts/eval.ts --write-baseline`)
```

`scripts/eval.ts` (`node scripts/eval.ts`) runs the evaluation; the logic is in `scripts/eval-lib.ts`. `tests/evals/library.test.ts` guards the baseline and `tests/evals/questions.test.ts` checks the question file.

## Corpus

`corpus/` is a frozen snapshot of seven current product documents, copied byte for byte from `docs/` on 2026-11-23, keeping their paths relative to `docs/`:

| Corpus file | Original |
| --- | --- |
| `architecture.md` | `docs/architecture.md` |
| `specs/context.md` | `context.md`, a design note |
| `specs/cut-core-infra.md` | `cut-core-infra.md`, a design note |
| `specs/real-files.md` | `real-files.md`, a design note |
| `specs/sessions-keep.md` | The session retention spec, since merged into `sessions.md`, a design note |
| `specs/sessions.md` | `sessions.md`, a design note |
| `specs/shared-primitives.md` | `shared-primitives.md`, a design note |

The originals have since been rewritten in English; the corpus keeps the snapshot. The corpus is a copy rather than a read of `docs/` because the documents keep changing; evidence would move and scores would stop being comparable. **Do not edit files under `corpus/`** and do not sync newer versions in. Replacing the corpus means writing a new question set and baseline.

The corpus is mostly Chinese prose mixed with English terms, identifiers, table names and error codes, which is the mixed-language text search has to handle. One file (`architecture.md`) is English.

## Question format

`questions.jsonl` is UTF-8, one JSON object per line, no blank lines, ending with a newline:

```json
{"id":"q14","lang":"zh","style":"keyword","queries":["外部程序 期限 秒"],"evidence":[{"source":"specs/real-files.md","contains":"外部程序经 `Host.run` 跑，每次给期限（120 秒）。"}]}
```

| Field | Meaning |
| --- | --- |
| `id` | `q01`, `q02`, ... consecutive, no duplicates |
| `lang` | Query language: `zh` (every subquery is Chinese with no Latin letters), `en` (no Chinese), `mixed` (a subquery has both, or subqueries differ) |
| `style` | `keyword` (a few words) or `question` (a sentence) |
| `queries` | 1 to 3 subqueries phrasing the same question; passed together as one `search` call's `queries` |
| `evidence` | One or more places that answer the question; finding any one counts. Each is `{ source, contains }`: `source` is the path relative to `corpus/` with `/` separators, `contains` is a single-line excerpt that occurs exactly once in that file |

`tests/evals/questions.test.ts` checks the format, the minimum counts, that each piece of evidence occurs exactly once, and that the corpus is exactly the files above. It does not run search.

## Hits and metrics

- **Hit:** a returned chunk comes from the evidence file and its byte range overlaps the byte range of `contains`. Both ranges are offsets in the document's **extracted text**: the runner reads the full extracted text through `store.readSection`, without a locator and with a budget no text reaches, and locates `contains` there (extraction strips a BOM and normalizes line endings; the corpus has neither, so the offsets match the files). If `contains` does not occur exactly once in the extracted text, the run fails.
- **`recall@1`, `recall@3`, `recall@8`:** the fraction of questions with at least one hit in the top k.
- **`mrr@8`:** the mean of the reciprocal rank of the first hit, 0 when there is none in the top 8.
- Each metric is reported overall and per `lang` and `style`. The `search` `limit` is 8.

## How the questions were written

- Questions were written by reading the corpus, before any retrieval run; evidence was checked only by counting occurrences of the excerpt. No question or piece of evidence was changed after seeing search results.
- Each question is something an agent working on this project might ask when it remembers a rule but not where it is written; the evidence answers it on its own.
- Queries may use terms from the source but do not copy `contains` or its sentence.
- English and mixed questions target places where the corpus really has English terms, identifiers or error codes.
- When the answer is stated in two files, both are listed as evidence.

## Counts

61 questions, 66 pieces of evidence.

| `lang` \ `style` | keyword | question | total |
| --- | --- | --- | --- |
| zh | 16 | 14 | 30 |
| en | 14 | 4 | 18 |
| mixed | 6 | 7 | 13 |
| total | 36 | 25 | 61 |

Minimums checked by the test: 40 questions, 15 Chinese keyword, 10 Chinese question, 10 English or mixed, and at least 2 questions per corpus file.

Questions per corpus file (a question with evidence in two files counts in both):

| Corpus file | Questions |
| --- | --- |
| `specs/context.md` | 16 |
| `specs/sessions.md` | 13 |
| `specs/real-files.md` | 12 |
| `specs/sessions-keep.md` | 9 |
| `architecture.md` | 8 |
| `specs/shared-primitives.md` | 4 |
| `specs/cut-core-infra.md` | 4 |

## Running

Use the Node version in `.node-version`:

```sh
node scripts/eval.ts                    # table and the questions missed in the top 8
node scripts/eval.ts --verbose          # also the first-hit rank of every question
node scripts/eval.ts --json             # full results as JSON (including each question's top 8 chunks)
node scripts/eval.ts --write-baseline   # also write the results to baseline.json
node --test tests/evals/questions.test.ts tests/evals/library.test.ts
```

The options combine. With `--json` no table is printed and `--verbose` has no effect; the baseline notice goes to standard error. Exit status: 0 on success; 1 when the run fails (invalid questions or corpus, evidence not exactly once in the extracted text, an incomplete index, any search with `stale` true or nonzero `dropped`, or an error from `core`); 2 for bad arguments.

**What it does.** It creates a throwaway data directory in the system temporary directory (`initStore` with a freshly generated key), ingests the corpus files in sorted order into the `user` scope (tier `open`, `source` relative to `corpus/`, no registered project), builds the index with `syncIndex` and checks every document is indexed without failures, calls `store.search({ scopes: ["user"], maxTier: "personal", queries, limit: 8 })` once per question, computes the metrics, then closes the store and deletes the directory, also on error. It never touches `~/.agent-whisker`, makes no network or model calls, and takes about a second.

**`baseline.json`.**

| Key | Meaning |
| --- | --- |
| `format` | Baseline file format, currently 1 |
| `revs` | `tokenizerRev`, `chunkerRev` of the code that produced it |
| `params` | `chunkMaxBytes`, `searchPerQuery`, `rrfK`, `bm25Weights` (body terms, body pairs, heading terms, heading pairs), `limit` |
| `corpus` | `files` ingested and `chunks` in the index |
| `questions` | Number of questions |
| `groups` | `all`, `lang.{zh,en,mixed}`, `style.{keyword,question}`, each `{ questions, firstHit, metrics }`. `firstHit[k]` counts questions whose first hit is at rank k+1; `metrics` are derived from `firstHit` by integer division, so the "not below baseline" comparison has no rounding issue |
| `missed` | Questions with no hit in the top 8 |
| `ranks` | First-hit rank per question, `null` when missed; `git diff` shows which questions moved |

**What the tests check.** `the library evaluation does not fall below its baseline` (run by `pnpm run check`): the revisions and parameters in the baseline equal the code's; two runs give identical results; an independent recomputation of hits from the corpus bytes agrees; question, file and chunk counts equal the baseline's; none of the 24 metrics (6 groups x 4) is below the baseline; the temporary directory is removed. A separate test compares the revisions, every table row, and the list and count of missed questions in this README with `baseline.json`.

**When to rewrite the baseline.** After changing tokenizer or chunker rules or revisions, `CHUNK_MAX_BYTES`, `SEARCH_PER_QUERY`, `RRF_K` or `BM25_WEIGHTS`; after adding, changing or removing questions or replacing the corpus; and after scores improve, to lock in the gain. When a metric drops, compare `--verbose` with the baseline's `ranks` first and rewrite only when the change is worth it, never just to make the test pass. Run `node scripts/eval.ts --write-baseline`, then update the table below and add a row to the baseline history.

**Determinism.** The same code, corpus and questions give bit-identical results. The corpus is ingested into the fixed `user` scope with the corpus directory as the home directory, so each hit's `source` is its corpus-relative path. User document ids are random. `chunk_id` follows `(scope, source, doc_id)` order, so BM25 ties, broken by `chunk_id`, follow labels; fusion ties are broken by `(scope, doc_id, ordinal)`, so a fusion tie between two documents would follow random ids; this corpus and its questions produce none, which the two runs of the baseline test check.

## Baseline

Written on 2026-11-30 for the current corpus. Tokenizer `t3`, chunker `c2`; `CHUNK_MAX_BYTES` 2000, `SEARCH_PER_QUERY` 50, `RRF_K` 60, `BM25_WEIGHTS` `[1, 1, 2, 2]`, `limit` 8. Corpus: 7 files, 87 chunks; 61 questions.

| Group | Questions | recall@1 | recall@3 | recall@8 | mrr@8 | First hit at rank 1...8 |
| --- | --- | --- | --- | --- | --- | --- |
| all | 61 | 0.656 | 0.852 | 0.934 | 0.761 | 40, 8, 4, 3, 1, 0, 0, 1 |
| `lang=zh` | 30 | 0.700 | 0.933 | 0.967 | 0.819 | 21, 6, 1, 1, 0, 0, 0, 0 |
| `lang=en` | 18 | 0.500 | 0.722 | 0.944 | 0.629 | 9, 1, 3, 2, 1, 0, 0, 1 |
| `lang=mixed` | 13 | 0.769 | 0.846 | 0.846 | 0.808 | 10, 1, 0, 0, 0, 0, 0, 0 |
| `style=keyword` | 36 | 0.694 | 0.861 | 0.944 | 0.788 | 25, 4, 2, 2, 1, 0, 0, 0 |
| `style=question` | 25 | 0.600 | 0.840 | 0.920 | 0.722 | 15, 4, 2, 1, 0, 0, 0, 1 |

Missed in the top 8 (4): q15, q32, q39, q50.

### Baseline history

| Date | Change | Scores | Why accepted |
| --- | --- | --- | --- |
| 2026-11-23 | New corpus (seven current product documents) and 61 new questions replace the development-era corpus and its 81 questions | New baseline; not comparable with the old one | Development-era documents no longer live in this repository |
| 2026-11-29 | `t1` → `t3`: `jieba-wasm` word segmentation, overlapping bigrams in Han words of three or more characters, and Chinese question stopwords | Mixed-language recall@1 rose from 0.615 to 0.769 versus `t1`; question recall@3 rose from 0.680 to 0.800 versus `t2` | The unchanged corpus still rewards exact compounds, while a question about 那半行 now finds 半行: q31 moved from rank 8 to 2 and q36 from outside the top 8 to rank 4 versus `t2` |
| 2026-11-30 | Ignore English question filler and normalize sentence punctuation in queries only; index stays at `t3` | q37 moved from rank 8 to 3; q61 entered at rank 8 | The other 59 ranks were unchanged; 9 of 24 metric cells improved and none fell |
