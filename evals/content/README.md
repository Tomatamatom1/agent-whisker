# Content evaluation on your own documents

English · [简体中文](README.zh-CN.md)

This kit measures whether library search puts the passage that answers a question among the first results, on documents of your own: the PDFs you have ingested into agent-whisker, and questions you write about them. It is not part of `pnpm run check`, because it needs your documents, your questions and an installed or checked-out `agent-whisker`.

The repository holds only the tools and this description. Your questions, your document list and every result stay in directories outside the repository; the freeze, score and tune tools refuse to write into the checkout.

## What the numbers are for

The kit is there to tell you, and the agent that uses your library, how to set your own measures and how to call the tools, and to show what the project cannot do on your documents:

- **How to ask.** The same question is searched in several forms: your own words, an English paraphrase, the keywords an agent would type, your words with those keywords. Which form finds the passage on your library tells you what to ask an agent to do. Full-text search matches words, so a question in a language the documents are not written in finds little: the agent has to turn it into the documents' words.
- **How many results to take.** Recall at 1, 3, 8 and 50 shows whether the answer is missing from the candidates or only ranked low. A low rank with a high recall@50 is a ranking problem, which a reranker can address; a low recall@50 is not.
- **Passages or documents.** The exploration questions compare passage results with document-grouped results (`group: "document"`), for work that starts by collecting material rather than looking up one fact.
- **Whether to rerank, and where to set a threshold.** The freeze, score and tune tools measure a judge model or reranker on saved candidates and tune its threshold offline, for one model version behind one server.
- **What the project cannot do.** Search returns whatever shares words with the query, usually a full list, and lexical scores have no absolute level: "the library has no answer" can only come from a judge or from the calling model. A table or a formula may be extracted badly by `pdftotext`, and a hit is a chunk, which may hold only part of a table's page.

What the numbers are not:

- **Not answer correctness.** A hit means the returned chunk overlaps an evidence line, not that a model answered right.
- **Relative, on one fixed question set.** Questions written by someone who has read the documents are easier than real requests: compare runs of the same questions on the same store, not your scores with anyone else's.
- **Small samples move.** One question is 1/n of every recall figure: read the per-question ranks before trusting a difference of a few questions.
- **Context size is not quality.** The footprint fields below show how much text a search puts into context; fewer bytes are better only at the same recall@3 or core coverage.

## The directory

```
evals/content/
  README.md
  tools/
    prepare.py            # build a work directory outside the repository: extract each listed PDF, copy the questions
    validate.py           # check the questions' format and that each evidence line occurs exactly once (copied into the work directory)
    run_eval.py           # search each question in four forms and score the hits
    explore_eval.py       # measure the exploration questions: coverage of the documents to collect
    rerank_eval.py        # rerank 50 lexical candidates with a judge model and compare the orders
    freeze_candidates.py  # save each question's lexical candidates once, with their labels
    score_candidates.py   # score frozen candidates with one model and save every score (dry run unless --send)
    tune_threshold.py     # tune and check a threshold offline from saved scores
    probe_context.py      # search again with a second, blind set of queries
    probe_rankers.py      # a local cross-encoder against a judge model on the same candidates
    probe_tables.py       # whether the page that holds a table's evidence answers its question
    probe_agent.py        # a chat model choosing the library tools through the MCP server
    corpus.py             # the one place that finds an original file from its label
    test_*.py             # synthetic tests (see Tests)
```

## What you need

- agent-whisker, installed (`~/.local/bin/agent-whisker`, which the scripts call) or this checkout (`run_eval.py --checkout-cli`; `freeze_candidates.py` always uses the checkout).
- Python 3 with its standard library; `probe_rankers.py --model` also needs `onnxruntime`, `numpy` and `tokenizers`.
- `pdftotext` (poppler). `prepare.py` extracts with `pdftotext -enc UTF-8`, as ingestion does, so the documents must be PDFs. A manifest entry that is not a PDF, or that `pdftotext` cannot extract, is named, the other documents are still tried, and `prepare.py` exits 1 without writing `manifest.json`.
- The documents ingested into the user library of the store you search, before you write a question, and left alone while you evaluate: no new ingestion, new versions or rebuilds during a run, because evidence is located by byte offsets in the extracted text. Every tool here searches from your home directory, which sees the user library and no registered project's documents, so the kit measures the user library only: ingest the documents outside any registered project ([CLI guide](../../packages/cli/README.md#ingest)).
- A private data directory outside the repository, named by `EVAL_CONTENT_DATA` (an absolute path).
- The folder that holds the documents, named by `EVAL_CORPUS_ROOT` (an absolute path), and the label prefix they were ingested under, `EVAL_SOURCE_PREFIX` ([Running it](#running-it)). `prepare.py` reads no file outside that folder.

## The data directory

```
$EVAL_CONTENT_DATA/
  manifest.jsonl      # the documents the questions are about
  questions.jsonl     # the passage questions
  explore.jsonl       # exploration questions (explore_eval.py only)
  explore_gold.jsonl  # their gold documents (explore_eval.py only)
  probe_blind.json    # blind queries (probe_context.py only)
  probe_agent.json    # tasks for probe_agent.py
```

### `manifest.jsonl`

One JSON object per line, one per document:

| Field | Meaning |
| --- | --- |
| `n` | An integer, unique in the file; questions name their document by it |
| `source` | The document's label as the store records it: `source` in the JSON of `agent-whisker ingest --json` and `agent-whisker catalog --json`. For a file under your home directory it is the path relative to the home directory at ingestion, without `~/` |
| `group` | A label of your choice, such as a folder; the score tables are split by the part before its first `/` |

Other fields are kept as they are. `prepare.py` adds `text`, the extracted file's name in the work directory: `n` zero-padded to three digits, such as `007.txt`.

### `questions.jsonl`

One JSON object per line, with exactly these fields; `validate.py` checks the fields, lengths, counts and unique evidence matches. Review the wording and whether the evidence actually answers the question yourself:

| Field | Meaning |
| --- | --- |
| `id` | Unique |
| `doc` | The `n` of the document that holds the answer |
| `kind` | The answer's shape: `prose`, `definition`, `number` (a figure or a clause number in the text), `table` or `formula` |
| `zh` | The question in your own words: in Chinese, at least six characters (see [Assumptions](#assumptions-and-what-is-not-there-yet)) |
| `en` | The same question in English, at least twelve characters, deliberately avoiding the words of the evidence line |
| `agent` | Two or three English keyword queries, 3 to 80 characters each: what an agent that knows the field but has not read this document would search for |
| `evidence` | One or two objects `{ "contains": "…" }`. Each `contains` is one line copied from the document's extracted text, 30 to 200 bytes, occurring exactly once in that text. Finding either counts |

Writing evidence lines:

1. Run `prepare.py` (below) before there is a `questions.jsonl`: it writes the texts and the manifest, says that there are no questions yet, and exits 0. Open the extracted text of the work directory, such as `texts/007.txt` for `n` 7: that is the text the store searched.
2. Copy a line that answers the question, character for character, without its line break. If it occurs more than once, take a longer or a neighbouring line.
3. A table cell often stands alone on its line, and a line that holds only a number is too short to be an evidence line and seldom occurs once. Take the table's title or the sentence that introduces it: the question then measures whether the table is found, not the cell.
4. Extraction may replace a formula's symbols. Prefer the prose line that states or names the formula.
5. Write every question, query and evidence line before the first search, and do not change them after seeing results; otherwise the set measures your edits.

Then run `prepare.py` again, which also copies `questions.jsonl` into the work directory, and `python3 -I "$W/validate.py"`, the copy there: it prints the counts per `kind`, the documents no question covers and the first 40 broken rules, and exits 1 when any rule is broken.

### The exploration files

For questions whose answer is a set of documents rather than a line. `explore.jsonl` holds one question per line: `id`, `type` (`collect` across several documents, `find` one document, `none` when the library has nothing), `zh` (what you would say at the start of a piece of work) and `agent` (two or three English queries). `explore_gold.jsonl` holds one line per question: `id`; `docs`, each `{ source, tier, how }` with optional `same` (labels of byte-identical copies or other editions, any of which counts) and `where` (sections or pages); `near_miss`, labels that look related and are not. `tier` is `core` (the work cannot be done without it) or `related` (worth taking along); `how` is how the document was recognised: `title`, `search` or `firstpage`.

### The probe files

`probe_blind.json` is `{ "<question id>": ["query", …] }`: a second keyword set for some questions, written from the `zh` text alone before any search. `probe_agent.json` is `[["<id>", "<question>"], …]`.

## Running it

```sh
export EVAL_CONTENT_DATA=/absolute/path/to/your/eval-data
export EVAL_SOURCE_PREFIX=the/label/prefix/of/the/corpus
export EVAL_CORPUS_ROOT=/absolute/path/to/the/corpus/folder
W=/absolute/path/outside/the/repository/work
python3 -I evals/content/tools/prepare.py "$W"
python3 -I "$W/validate.py"
python3 -I evals/content/tools/run_eval.py "$W" "$W/base.json" --state-db /absolute/path/to/store/derived/state.db
```

`$W` then holds the extracted texts, copies of the manifest, the questions and `validate.py`, and the results in `base.json`; the sections below use it too. Delete it when you no longer need them.

`--state-db` is the `derived/state.db` of the store the CLI actually searches (the `AGENT_WHISKER_HOME` the launcher or your environment sets, otherwise `~/.agent-whisker`); it is opened read-only. `run_eval.py` searches with your installation's settings, reranking included when it is configured; set `AGENT_WHISKER_RERANK=off` to measure lexical order alone. It prints recall@1/3/8/50 and mrr@8 for each question form (`zh`, `en`, `agent`, `zh+agent`), and for `zh+agent` per `kind` and per `group`, and writes every question's ranks to the output file.

`EVAL_SOURCE_PREFIX` is the label prefix the documents had at ingestion (the labels in `manifest.jsonl` start with it), and `EVAL_CORPUS_ROOT` the absolute path of the folder that holds them now; labels do not change when the folder moves. `prepare.py` and `probe_tables.py` read `<EVAL_SOURCE_PREFIX>/<rest>` from `<EVAL_CORPUS_ROOT>/<rest>`, and refuse a label outside the prefix, one with `..`, a path that resolves outside the root (a symbolic link included) and a missing file. Without `EVAL_CORPUS_ROOT`, `prepare.py` stops before reading anything and says what to set, since it writes what it reads into the work directory, and `probe_tables.py` reads `~/<label>` inside `~/<EVAL_SOURCE_PREFIX>` only. After extracting from a moved folder, check that the original-file and extracted-text hashes still match the store's before trusting byte offsets.

### Exploration (optional)

`explore_eval.py` measures the exploration questions. It needs the installed launcher `~/.local/bin/agent-whisker` (it has no `--checkout-cli`) and the two [exploration files](#the-exploration-files), `explore.jsonl` and `explore_gold.jsonl`, in the data directory:

```sh
python3 -I evals/content/tools/explore_eval.py "$W/explore.json"
```

It counts the result slots taken by navigation files (contents pages, indexes) apart from the gold. `EVAL_NAV_PATTERN`, a Python regular expression searched in each hit's label, names them; the default is `(^|/)README\.md$`.

## How a hit is counted

`run_eval.py` reports two scores side by side:

- **Strict:** a returned chunk's `source` is the gold document's and its byte range overlaps an evidence line. The JSON keeps `rank` and `doc_rank`; the tables show `r@1/3/8/50`, `mrr@8` and `doc@8`.
- **Same original file:** the original-file hash of the returned chunk's document equals the gold document's, and the ranges overlap. The JSON adds `hash_rank`; the tables add `hash@1/3/8/50` and `hmrr@8`. The copies a deduplicated hit lists in `also` count too, at the rank of the main hit; `also` carries no offsets, so there the returned `text` must contain an evidence line verbatim. An empty result is a miss in both.

The hashes come from the `--state-db` given: `documents.current_version` joined to `versions.source_hash` on `max_tier`, `scope`, `doc_id` and `version`. That is the hash of the ingested file's bytes, not of the extracted text; catalog and search answers do not carry it. A source with no hash or several, an unreadable database or a malformed `also` stops the run instead of counting as a miss.

`rerank_eval.py` keeps an older, wider score as well: a chunk of any document that contains an evidence line verbatim counts. It is not the same-original-file score and the two are not to be mixed.

Both scripts score only a search that returned a valid `hits` array; an empty array is a miss. A search that exits non-zero, returns invalid JSON or a malformed hit stops the run, so a failure is never counted as a miss, and only a complete run (exit status 0) is comparable.

## Context footprint

`run_eval.py` also prints `context footprint by mode (useful = proxy)`. Each column is the mean over questions of a per-question figure (a share is computed per question, then averaged). When fewer than eight hits come back, the hits returned are the denominator; an empty result counts zero.

| JSON field | Column | Meaning |
| --- | --- | --- |
| `n` | `candidates` | Hits the search returned (not the retriever's internal candidates) |
| `sources8` | `sources8` | Distinct `source` among the first eight main hits |
| `hashes8` | `hashes8` | Distinct original-file hashes among them |
| `top_source_share8` | `top-src8` | Hits of the most frequent `source` in the first eight, over the hits returned |
| `dup8` | `dup8` | Hits in the first eight whose text repeats an earlier one's |
| `dup_bytes8` | `dup-bytes8` | UTF-8 bytes of those repeated texts, each repetition counted |
| `bytes8` | `body-bytes8` | UTF-8 bytes of the first eight texts, repeats included, without titles, metadata or JSON |
| `useful_hits8` | `useful-hits8` | Hits in the first eight that cover evidence by the `hash_rank` rule (`also` included), each counted once |
| `useful_bytes8` | `useful-bytes8` | Whole-text bytes of those hits, repeats included |
| `useful_fraction8` | `useful-frac8` | `useful_bytes8 / bytes8`; zero when `bytes8` is zero |

Source counts and the top share count returned main hits only; `also` affects only whether evidence is covered. Useful bytes are a proxy for evidence coverage, not for correctness: a chunk may hold a little evidence and much else.

`explore_eval.py` compares five ways of taking results: `joint8` and `joint20` (all of a question's queries in one search, the first 8 or 20 hits), `each8` (each query alone, the first eight of each, combined), `doc8` and `doc20` (the first chunk of each document among `joint`'s first 50, then the first 8 or 20 documents, which is what document-grouped results give). For each it reports core and related coverage (a gold document or any of its `same` copies found), distinct documents, bytes, navigation hits, the largest source share and duplicate bytes. It also compares the gold marked `how: title` with how many gold documents share a word with the queries in their catalog title or file name, and how many catalog entries do. `none` questions show what the search returns when the library has nothing.

## Reserved slots per subquery

`run_eval.py --reserve-per-query <0–50>` passes `--eval-reserve-per-query` to the CLI: each subquery keeps that many places in the fused pool for candidates only it found. `0` is the control (normal duplicate backfill, nothing reserved); giving any value, `0` included, turns reranking off. It changes which candidates enter the pool, not the fused scores or each subquery's limit of 50. It is not a default and not offered over MCP.

```sh
export AGENT_WHISKER_HOME="${EVAL_STORE_COPY:?a copy of the store}"
for slots in 0 5 10 15; do
  python3 -I evals/content/tools/run_eval.py "$W" "$W/reserve-$slots.json" \
    --checkout-cli --state-db "$AGENT_WHISKER_HOME/derived/state.db" --limit 50 --reserve-per-query "$slots" || break
done
```

Run it from a checkout with its locked dependencies installed and the Node of `.node-version` on `PATH`; it does not replace the installed CLI.

## Scores once, thresholds offline

`RERANK_THRESHOLD = 0.5` in `packages/core/src/rerank.ts` is only the default reading of a judge's answer; it has not been tuned on your library. The three tools below follow Husain and Saha, [How To Use Decision Models for Evals](https://hamel.dev/blog/posts/decision-model-evals/): set the minimum requirements, tune the threshold by cross-validation on saved scores, check whether the scores read as probabilities, then weigh the cost. Tuning sends no request. Every output holds passage text or question ids and goes to a directory outside the repository.

1. **`freeze_candidates.py <W> <F> --store <store copy> --mode agent|zh+agent|zh|en`** searches each question once with this checkout's CLI on the store given (`AGENT_WHISKER_HOME`; the default store `~/.agent-whisker` is refused), with `--no-rerank` and `AGENT_WHISKER_RERANK=off`, 50 hits, deduplicated by text hash with the first rank kept. Each candidate gets two labels: `strict` (same source, range overlaps the evidence) and `any` (`strict`, or the text contains an evidence line verbatim). It writes `candidates.jsonl`, `pools.jsonl`, `unanswerable.jsonl` (each pool without its `any` positives, a set of questions the library cannot answer) and `freeze.json`, into `F`, created with mode 0700 and files 0600. A failed search, a stale index, a dropped chunk or an applied rerank stops it with nothing written. The CLI returns at most 50 hits, so the unanswerable pools are not refilled.
2. **`score_candidates.py <F> --name <arm> --backend gateway|rerank --query zh|en|agent|both [--questions <W>/questions.jsonl]`** is a dry run by default: it counts the requests to send and estimates their input tokens. Sending needs `--send` and `--max-calls N`, and stops after N requests; it costs whatever your endpoint charges. The endpoint and model are `--url` and `--model` (or `EVAL_SCORE_URL` and `EVAL_SCORE_MODEL`); the bearer key is read from the variable `--key-env` names (default `EVAL_SCORE_KEY`) and never printed or written. `gateway` sends what `rerank.ts` sends to [the judge gateway](../../packages/core/README.md#the-judge-gateway), byte for byte, one candidate per request; `rerank` sends `{model, query, documents}`, one request per question. Only `open`-tier passages are sent. Scores are appended to `F/scores-<arm>.jsonl` with the question, candidate, score, input tokens, time, backend, model and query form; a run can be resumed, and a failed call is retried the next time. A scores file whose backend is neither `gateway` nor `rerank` stops this tool and `tune_threshold.py` with the file's name and line.
3. **`tune_threshold.py <F> <scores file>... [--final]`** holds out a fifth of the questions of each `kind` (fixed seed), evaluated only with `--final`, and runs repeated five-fold cross-validation on the rest. It reports ranking (top 3 and top 8 after reordering by score, wins and losses against lexical order), keeping a passage (the highest threshold whose recall is at least the floor, with held-out precision, recall and F1, beside the same at 0.50), saying the library has no answer (false refusals on answerable questions and refusals on the unanswerable set), calibration (Brier score, reliability in five bins, Platt scaling fitted out of fold) and cost. A split that cannot meet the floors is reported as infeasible, never relaxed. It writes `report.json`, `report.txt` (numbers and question ids only) and `review-labels.jsonl`, the highest-scoring negatives, for checking labels by hand.

A threshold holds for the model version that produced the scores. Score with a fixed version, not an alias that moves to newer versions, and score again when the model changes; every score row records the model name.

```sh
F="/absolute/path/outside/the/repository/agent"
python3 -I evals/content/tools/freeze_candidates.py "$W" "$F" --store "${EVAL_STORE_COPY:?a copy of the store}" --mode agent
python3 -I evals/content/tools/score_candidates.py "$F" --name judge-zh --backend gateway --query zh   # dry run
# then: ... --send --max-calls <limit> --url <endpoint> --model <version>
python3 -I evals/content/tools/tune_threshold.py "$F" "$F/scores-judge-zh.jsonl"
```

## Probes

Experiments that each answer one question about the tools; each script says its use at its top.

- **`probe_context.py <W> <store copy> [--rows FILE] [--candidates FILE]`** searches every question with its `zh` text and `agent` queries and, for the questions in `probe_blind.json`, with its `zh` text and the blind queries too, and reports how many are found at 1, 3, 8, 20 and 50 by three rules: the hit rule above, a chunk containing an evidence line, and every evidence line found in the right document. `--candidates` saves the blind questions' deduplicated candidates for `probe_rankers.py`.
- **`probe_rankers.py <candidates> <out> --model <ONNX directory> | --judge`** scores the same candidates with a local cross-encoder or with a judge model at `--url` (or `EVAL_SCORE_URL`) with `--judge-model` (or `EVAL_SCORE_MODEL`) and the key in `--key-env` (default `EVAL_SCORE_KEY`), and reports the rank of the evidence at depths 10, 20 and 50. It accepts only `open` user-scope documents under `EVAL_SOURCE_PREFIX`.
- **`probe_tables.py <W> <out> --ids ID,… [--ask] [--anchors-only]`** takes the named table questions, finds the page of each evidence line, and with `--ask` asks a chat model the question with that page as `pdftotext` gives it, plain and with `-layout` (or only the evidence lines, with `--anchors-only`). The endpoint is an OpenAI-compatible chat completions URL, `--url` (or `EVAL_CHAT_URL`) with `--model` (or `EVAL_CHAT_MODEL`) and the key in `--key-env` (default `EVAL_CHAT_KEY`).
- **`probe_agent.py <store copy> <out>`** gives a chat model the three library tools from the MCP server and each task of `probe_agent.json`, with up to four tool rounds of at most two calls, at the chat endpoint set as for `probe_tables.py`. It sends that endpoint each task, the three tools' descriptions and the server's answers whole, so the store must hold only documents under `EVAL_SOURCE_PREFIX` and no collected sessions (it refuses one that `sessions sync` has run on), which keeps your other documents and your sessions out of what it sends. It shows whether the tools are reachable and how a model uses them, not a success rate.

`rerank_eval.py` takes its judge from `EVAL_SCORE_URL`, `EVAL_SCORE_MODEL` and `EVAL_SCORE_KEY`, and sends it only `open`-tier passages, as core's reranker does; a passage of another tier keeps its place unscored. No script has a default endpoint, model or key; without an endpoint and a model it stops before its first request.

## Assumptions and what is not there yet

- **No example data.** There is no sample data directory, no tool that picks documents for `manifest.jsonl`, and no tool that drafts questions or evidence lines: you write them by hand, as above.
- **PDF only.** `prepare.py` extracts with `pdftotext`; a library of Markdown, DOCX or other files cannot be evaluated with this kit as it is.
- **A Chinese `zh`.** `validate.py` requires the `zh` question to contain Chinese and the `en` and `agent` queries to contain none: the kit was written for someone who asks in Chinese about documents mostly in English. Another pair of languages needs those checks changed, and the system prompts of `probe_agent.py` and `probe_tables.py`, which are in Chinese.
- **The installed launcher.** `explore_eval.py`, `probe_agent.py`, `probe_context.py` and `rerank_eval.py` run `~/.local/bin/agent-whisker` by that path, as `run_eval.py` does without `--checkout-cli`; only `freeze_candidates.py` always runs this checkout's CLI.
- **Defaults sized for one question set.** `tune_threshold.py --max-false-refusal` defaults to 3/124, three false refusals in a set of 124 questions; pass the fraction that fits your set.
- **Results stay yours.** Nothing here uploads anything, and nothing you produce belongs in the repository: keep the data directory, work directories and outputs outside it.

## Tests

Synthetic, with no corpus, store, CLI, network or model:

```sh
python3 -I evals/content/tools/test_search.py        # run_eval.py and rerank_eval.py scoring, explore_eval.py footprint
python3 -I evals/content/tools/test_corpus.py        # finding original files from labels; preparing a work directory
python3 -I evals/content/tools/test_saved_scores.py  # freeze, score and tune
python3 -I evals/content/tools/test_endpoints.py     # endpoint, model and key settings; the navigation pattern
```

`test_saved_scores.py` compares the `gateway` request body with one that `node` produces through `rerank.ts`, byte for byte.

CI runs all four after `pnpm run check`, as `python3 -I -B -m unittest discover -s evals/content/tools -p 'test_*.py'`; run them by hand after changing a tool.
