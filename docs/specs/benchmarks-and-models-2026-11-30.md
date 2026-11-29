# External memory benchmarks, System One decision reranking, and Clairic-Flash extraction

[Design notes](README.md)

Recorded on 2026-11-30 against `main` (`T19`–`T20`). All benchmarks ran against isolated scratch directories outside the live store; no private document text or API credentials are reproduced here.

---

## 1. External memory and session benchmarks (`LongMemEval-S` and `ADEBENCH`)

Following an audit of competing MCP memory engines (`Engram`, `agentmemory`, `gbrain`, `Mem0`, `Supermemory`, `Hindsight`, `Dakera`, `Memoose`, `Jev-Mem`, and `ADE Brain`), we evaluated `agent-whisker` directly on the two public, deterministic retrieval benchmarks cited in that literature: **`LongMemEval-S`** (Wu et al., ICLR 2025; `xiaowu0162/longmemeval-cleaned`, 500 questions over multi-session chat histories) and **`ADEBENCH`** (`adecubed/adebench` v0.2.17, deterministic MCP door evaluation with zero LLM judge).

### 1.1 `LongMemEval-S` (500 instances, 470 answerable retrieval questions, ~115k tokens per history)

Each instance's haystack (~40–50 multi-turn chat sessions) was written as isolated JSONL transcripts, indexed via `store.syncSessions()`, and queried through `store.searchSessions({ group: "session", limit: 10 })` on M-series Apple Silicon (Node 26.13.1, SQLite FTS5 `t3`, **zero embeddings, zero write-time LLM extraction, zero read-time reranker**). Following `adebench/examples/longmemeval`, we report both **`strict@5`** (every ground-truth `answer_session_id` present in top 5) and **`hit@k`** (at least one ground-truth session in top `k`), excluding the 30 `_abs` abstention IDs from retrieval recall denominators.

| System / Retrieval Mode | Embeddings / Write LLM | `strict@5` (all evidence) | `hit@1` | `hit@5` | `hit@10` | `MRR@10` | Latency (`p50` / `p95`) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `ADE Brain` Stage 1 (raw FTS5 BM25 reference) | none | 64.5% | — | — | — | — | — |
| `ADE Brain` Stage 3 (stopword-cleaned BM25, no vectors) | none | 82.6% | — | — | — | — | — |
| `ADE Brain` Stage 4 (`bge-small` vectors + RRF) | local embeddings | 86.4% | — | — | — | — | — |
| **`agent-whisker` (`t3` pre-`T20`, raw English question)** | **none** | **79.79%** (375/470) | 85.32% | 94.89% | 97.45% | 0.8940 | 12.82 / 21.04 ms |
| **`agent-whisker` (`t3` + EN question stopwords, `T20` raw question)** | **none** | **82.34%** (387/470) | **86.17%** | **95.32%** | **97.45%** | **0.9041** | **6.06–10.76 / 11.00–31.11 ms** |
| `agent-whisker` (mechanical 3–4 word clause split) | none | 55.74% (262/470) | 54.68% | 76.60% | 88.30% | 0.6456 | 6.30 / 10.48 ms |

#### Per-category breakdown (`agent-whisker` with `T20` English question stopword normalization)

| Question Category | `n` | `strict@5` (pre-`T20` → `T20`) | `hit@1` | `hit@5` | Diagnosis |
| --- | ---: | ---: | ---: | ---: | --- |
| `single-session-assistant` | 56 | 100.0% → **100.0%** | **100.0%** | **100.0%** | Exact assistant terms land at Rank #1 on every instance. |
| `single-session-user` | 64 | 100.0% → **100.0%** | **96.9%** | **100.0%** | Direct user facts resolve deterministically via FTS5 BM25. |
| `knowledge-update` | 72 | 94.4% → **98.6%** (+4.2 pp) | **95.8%** | **100.0%** | Stripping `what/did/is/my` eliminated false ties with unrelated sessions. |
| `temporal-reasoning` | 127 | 73.2% → **75.6%** (+2.4 pp) | **85.0%** | **92.9%** | Date-relative phrasings (`how many days between...`) put at least one session in top 5 92.9% of the time. |
| `single-session-preference` | 30 | 66.7% → **73.3%** (+6.6 pp) | 36.7% | **73.3%** | Remaining 26.7% misses are pure lexical-paraphrase gaps (e.g. asking about `"outdoor hobbies"` when the user mentioned `"kayaking"`). |
| `multi-session` | 121 | 61.2% → **64.5%** (+3.3 pp) | **82.6%** | **95.0%** | Requires 2–4 distinct sessions simultaneously inside top 5; `hit@5` is already **95.0%** and `hit@10` (`limit: 10`; MCP `session_search` defaults to `limit: 8`) is **97.45%–97.66%**. |

#### Engineering takeaways from `LongMemEval-S`

1. **English question stopwords halved FTS5 latency and closed the lexical ceiling**: Stripping English interrogative/auxiliary stopwords in [`packages/core/src/tokenize.ts`](../../packages/core/src/tokenize.ts) (when substantive words remain, without changing `TOKENIZER_REV`) avoided posting-list scans on ubiquitous function words and raised `strict@5` on raw unmodified questions to **82.34%** (387/470 vs `ADE Brain` Stage 3's 388/470 = 82.6%).
2. **Top-5 and Top-10 windows capture 95.32%–97.66% of ground-truth sessions**: Without paying continuous background embedding or LLM extraction costs, `hit@5` reaches **95.32%** (well inside `session_search`'s default `limit: 8`) and `hit@10` (`limit: 10`) reaches **97.45%–97.66%**.
3. **Multi-query (`queries: [...]`) must separate semantic facets, not slice sentences mechanically**: Splitting a single natural-language question mechanically into 3–4 word n-gram clauses degraded `strict@5` by **-26.6 pp** (`82.34% → 55.74%`) because generic verb clauses scored unrelated sessions via RRF. Tool schemas in [`packages/mcp/src/tools/definitions.ts`](../../packages/mcp/src/tools/definitions.ts) therefore guide models to pass distinct facet phrases or cross-lingual synonyms rather than fragmented sentence slices.

---

### 1.2 `ADEBENCH` (`adecubed/adebench` v0.2.17, Core 55-point MCP door leaderboard)

`ADEBENCH` scores the **literal text** returned by an MCP server (`door_text`) across four Core sections (**55 points total**: `door` 25 + `updates` 10 + `time` 10 + `abstention` 10) plus optional architectural sections (`cards` 15, `live_state` 10, `file_search` 10, `graph` 10; `SKIP` when an architecture does not expose that construct, leaving the denominator honestly). We implemented a zero-import external adapter (`AgentWhiskerAdapter`) driving `agent-whisker mcp` over stdio JSON-RPC and ingesting dated documents (`source_modified` preserved from file `mtime`) plus Claude Code JSONL episodes (`sessions sync`).

| Rank Ref (`sets/quick`) | System | Model on Write | Model on Read | Core (`/55`) | `door` (`/25`) | `updates` (`/10`) | `time` (`/10`) | `abstention` (`/10`) | MCP `tools/list` Bytes |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| #1 | `Dakera` | local embeddings | local rerank | 51.9 | 21.9 | 10.0 | 10.0 | 10.0 | — |
| #2 | `ADE Brain` | LLM distillation | hybrid + cards | 48.8 | 21.9 | 10.0 | 10.0 | 6.9 | — |
| **—** | **`agent-whisker` (`T21` strict `hits`; weak candidates in `more`)** | **none** | **`jev-latest` (`1–2` calls)** | **`42.1`** | **`18.8`** | **`3.3`** | **`10.0`** | **`10.0`** | **`9,234` (7 tools)** |
| #3= | `Aionforge` | embeddings | hybrid | 41.8 | — | — | — | — | — |
| #3= | `supermemory` | `gemini-3.1-flash-lite` | cloud hybrid | 40.5 | — | — | — | — | — |
| **#3=** | **`agent-whisker` (strict raw `hits`, `T20` + `Decide`)** | **none** | **`jev-latest` (`1–2` calls)** | **`40.4`** | **`18.8`** | **`3.3`** | **`10.0`** | **`8.3`** | **`9,234` (7 tools)** |
| #3= | `gbrain` | embeddings (`nomic`) | hybrid | 40.4 | 18.8 | 3.3 | 10.0 | 8.3 | — |
| **—** | **`agent-whisker` (`T20` lexical-only, `rerank=off`)** | **none** | **none** | **`38.7`** | **`18.8`** | **`3.3`** | **`8.3`** | **`8.3`** | **`9,234` (7 tools)** |
| #5 | `Hindsight` | `gemini-3.5-flash-lite` | reranker | 36.3 | 18.8 | 3.3 | 7.5 | 6.7 | ~72,000 (36 tools) |
| #6= | `agentmemory` | none / `gemini-3-flash` | FTS5 + vectors | 35.5 | 18.8 | 3.3 | — | — | — |
| #6= | `engram` | none | FTS5 BM25 | 35.2 | 18.8 | 3.3 | — | — | ~14,200 (19 tools) |
| #7= | `mem0` | `gemini-3-flash` | vector search | 34.2 | 18.8 | 3.3 | — | — | — |
| #12= | `Jev-Mem` | System-One (`Laya`) | graph + vectors | 31.9 | 18.8 | 3.3 | 6.7 | 3.3 | — |

The larger **`sets/public2`** suite has 46 documents, 12 session episodes, 24 door questions and 12 abstention questions (`sha256 4b5363cef18f`). With `System One: Decide`, moving weak candidates out of `hits` on `confident: false` raises strict Core from the `T20` result of **`40.7 / 55`** to **`43.5 / 55`**. Only abstention changes (`7.2/10` → `10.0/10`, 12/12); `door` remains `21.9/25` (21/24), `updates` `3.3/10`, and `time` `8.3/10`.

#### Architectural findings from `ADEBENCH`

1. **With no write-time model and read-time `System One: Decide`, strict Core is `42.1 / 55` on `sets/quick` and `43.5 / 55` on `sets/public2`; the seven default tool definitions occupy `9,234` bytes**:
   - Even with `rerank=off` (zero model on write and zero model on read; `library_search` `p50 = 16 ms`, `session_search` `p50 = 5 ms`), `T20` reaches **`38.7 / 55`**, outscoring keyless and LLM-extraction memories (`Hindsight 36.3`, `agentmemory 35.5`, `engram 35.2`, `mem0 34.2`).
   - `library_search` stamps `source_modified` on `docs[docId]` from each file's filesystem `mtime`, preserving imported historical dates (`2021-03-14`) without write-time LLM rewriting (`time: 10.0 / 10` on `quick`).
   - On the 16 invented-entity questions (`4` on `quick`, `12` on `public2`), `System One: Decide` (`typesafe/jev-latest`, `p50 = 414 ms`) returned no hits on four and flagged the other twelve `confident: false`. `T20` still included up to three weak passages in `hits` on an unsure result. `T21` leaves `hits` empty and puts their locators, without passage text, in `more`. The strict scorer therefore sees an abstention without any adapter-side filtering: `10.0/10` on both sets, up from `8.3/10` on `quick` and `7.2/10` on `public2`. Reranking also cut delivered payload size by **78%** from pre-`T20` (`4,872` → `2,211` → `1,073` mean chars).
2. **Honest structural boundary (`updates: 3.3 / 10` and `write-back`)**:
   - Like `gbrain`, `engram`, `Hindsight`, `mem0`, and `Jev-Mem`, `agent-whisker` is an immutable/versioned document and transcript store rather than an autonomous fact-supersession database: ingesting a second unlinked file stating `"port 9000"` without `--doc <id>` or `document remove` leaves `"port 8000"` in the corpus, and indexing a degraded assistant session (`"I have no record of that..."`) makes that transcript searchable in `session_search`. Furthermore, our external adapter writes via CLI (`agent-whisker ingest` + `sessions sync`) because `agent-whisker` intentionally exposes a read-only MCP surface; any public citation should state both boundaries plainly.

---

## 2. `System One: Decide` reranker audit and cloud/local bake-off

### 2.1 Audit of historical 50-call gateway traffic

Inspecting retained engineering sessions (`11-19` and `11-23`) via `session_search` and `session_read` revealed that the legacy pointwise `judgeGateway` implementation issued **1 HTTP POST per candidate passage** (`limit = 50`):

- Across a 124-question evaluation run, the legacy client sent **6,122 HTTP requests** (49.4 requests/search) and consumed **4,443,444 input tokens** (~35.8k tokens/search) at `1.5–2.2 s` per search.
- Independent `noul` scores without listwise comparison compressed scores near `0.97–0.99` on multi-volume statutes and occasionally stranded exact statutory clauses behind 8+ broad commentary chunks.

### 2.2 End-to-end ~9,000-document corpus benchmark

Tested across four representative queries on a ~9,000-document bilingual corpus (`Q1` Chinese-to-English `ISA 240` fraud rebuttal documentation; `Q2` 12-volume tax statute 12-month holding-period rule; `Q3` Chinese-to-English `IFRS 15 B34–B38` principal/agent indicators; `Q4` unanswerable decoy matching 50 `IFRS 15` passages on `"Martian plutonium mining royalty rate in 2099"`):

| Rerank Mode / Model | HTTP Calls / Search | Input Tokens / Search | Wall Latency (`Q1 / Q2 / Q3 / Q4`) | Ranking & `Q4` Unanswerable Abstention |
| --- | ---: | ---: | ---: | --- |
| 1. `rerank: false` (lexical FTS5) | 0 | 0 | `78 / 149 / 163 / 119 ms` | `Q4` falsely returns 3 irrelevant `IFRS 15` passages (~16 KB noise). |
| 2. Legacy cloud `typesafe/jev-latest` (50x `noul:1`) | 50 | `33k–42k` | `2231 / 1954 / 1825 / 923 ms` | `Q2` top-2 tied at `0.98 vs 0.97`; `Q3` missed official standard PDF behind study notes. |
| 3. **Batched cloud `typesafe/jev-latest` (`noul:20 → choice:1`)** | **`1–2` (-96%)** | **`7.8k–14.5k` (-70%)** | **`740 / 518 / 438 / 634 ms` (3.0x–4.2x faster)** | `Q2` separated **`0.99 vs 0.70`**; `Q3` promoted official standard PDF to #1; `Q4` rejected in **1 call** (`confident: false`, `0.02`). |
| 4. **Local `vllm-d3-lite` (`Qwen3.5-0.8B Q8_0`, 1.1 GB, `#choice`)** | `2–3` | 0 (local Metal) | **`929 / 1745 / 1382 / 927 ms`** | Hit all 3 statutory sources (`Vol.03 p.698`); `Q4` rejected (`p_none = 0.931`, `confident: false`). |
| 5. **Local `vllm-d3-nano` (`Qwen3.5-2B Q8_0`, 2.6 GB, `#choice`)** | `2–3` | 0 (local Metal) | `1704 / 3168 / 2633 / 1673 ms` | Matched cloud `jev-latest` top-1 selections; `Q4` rejected (`p_none = 0.994`, `confident: false`). |

*(Two additional local GGUFs were benchmarked on `llama-server b12719`: `LiquidAI/d1-2B` Q8_0 1.8 GB and `h2oai/h2o-lightning-4b` Q4_K_M 2.7 GB; `vllm-d3-lite` 0.8B delivered the best sub-1.8s latency/accuracy Pareto frontier on Apple Silicon.)*

### 2.3 `llama-server` multi-question KV multiplication trap and `#choice` protocol

- **Root cause**: On 20 real 2 KB library chunks (`state` ≈ 20,220 bytes / ~6,500 tokens), Cloudflare's hosted `jev-latest` shares prefix KV across all 20 `noul` questions in a single request (`438–740 ms`). Local `llama-server` (`b12719` `/v1/systemone`), however, duplicates the `state` prompt per question inside a multi-question `noul` batch (`6,500 × 20 ≈ 130,000` tokens), overflowing `-c 32768` with `HTTP 500` or multi-second stalls.
- **Solution in [`packages/core/src/rerank.ts`](../../packages/core/src/rerank.ts)**:
  1. Cloud gateways default to `noul:20` + optional `choice:1` tie-breaker over up to 8 finalists (`1–2` HTTP calls total).
  2. Appending `#choice` to `AGENT_WHISKER_RERANK_URL` (e.g. `http://127.0.0.1:8080/v1/systemone#choice`)—or automatic fallback when a local gateway rejects a multi-question `noul` batch with `HTTP 400/413/500`—runs parallel 10-passage `choice` semifinals (`options` + `"none"`) followed by a 1-call `choice` final. Because each `choice` request contains a single question (`best`), `llama-server` prefills `state` once per slice (`~420 ms` on `vllm-d3-lite`).

---

## 3. `Clairic-Flash` 9B (`System One: Extract`) evaluation and integration

### 3.1 Runtime and quantization findings

- **Broken community GGUFs vs working MLX 4-bit**: Community GGUF conversions of `clairic-flash` (`Qwen3.5-9B` VLM backbone) strip the `mmproj` vision projector and custom `systemone` chat template, breaking visual table reading. By contrast, **`mlx-community/clairic-flash-4bit`** (`5.97 GB` on Apple Silicon Unified Memory, `clairic-runtime`) loads in **2.52 s** and serves Cloudflare's native **`POST /v1/systemone`** extraction protocol (`documents`, `images`, `fields` constrained via `xgrammar`, returning typed `{ value, confidence, p_null }`).
- **Architectural scope**: `Clairic-Flash` is **not** a full-document PDF-to-Markdown OCR engine (`MAX_IMAGES = 4` total PDF pages + images, `4 MiB` per item, `8 MiB` decoded total, schema-constrained output slots only). Using it at `ingest` time over 9,000+ PDFs would be both impossible (4-page cap) and destructive to prose search. Instead, it complements `pdftotext` as an **on-demand structured page/image reader** after `library_search` / `library_read` locates the relevant pages.

### 3.2 Blind evaluation on complex financial PDFs vs `pdftotext`

Tested with `state: ""` (pure visual reading of `qpdf`-sliced PDF pages, zero extracted text fed) on two adversarial filings where default `pdftotext` collapses column order:
1. **NVIDIA FY2024 Form `10-K` p. 126** (three borderless multi-column tables on one page, em-dash `—` nulls, and accounting parentheses `(4,890)`).
2. **Listed retail FY26 preliminary financial report pp. 1–2** (prior-period bracketed losses `(32,892)` / `(39,465)` and `n/a` percentage cells).

| Extraction Case | Ground Truth on PDF Page | `pdftotext` Default | `Clairic-Flash` (`clairic-flash-4bit`) | Confidence / `p_null` |
| --- | --- | --- | --- | --- |
| NVDA fiscal year-end (`date`) | `Jan 28, 2024` | detached header text | **`"2024-01-28"`** | `conf: 0.904` |
| NVDA gross margin % FY24 / FY23 (`number`) | `72.7%` / `56.9%` | interleaved across 20 lines | **`72.7` / `56.9`** | `0.9973` / `0.9978` |
| NVDA acquisition termination % FY24 (`number`) | `—` (em-dash) | raw `—` detached from row | **`null`** | non-numeric rejected |
| NVDA segment table (`list<object>`, 3 × 5) | 12 numbers across Compute, Graphics, Total | labels & numbers scrambled | **12/12 exact** (`22.3 s`, 65 steps) | structured array |
| NVDA All Other operating loss (`number`) | `$(4,890)` | `(4,890)` detached | **`-4890`** (`source_only` omitted) | `conf: 0.881`, `p_null: 6e-6` |
| Decoy field: standalone `Automotive` segment row | absent on p. 126 | N/A | **`null`** (zero hallucination) | **`p_null: 0.999998`** |
| Preliminary report 7 scalar metrics across 2 pages | `510,732`, `+4.6%`, `18,652`, `(32,892)`, `n/a`, `11,166`, `(39,465)` | columns merged | **7/7 exact** (`510732`, `4.6`, `18652`, **`-32892`**, **`null`**, `11166`, **`-39465`**) in **`4.78 s`** | `conf: 0.945–0.997` |

### 3.3 Production integration (`packages/core/src/clairic.ts`, CLI `extract`, MCP `library_extract`)

1. **Zero schema overhead when unconfigured**: `library_extract` ([`packages/mcp/src/tools/extract.ts`](../../packages/mcp/src/tools/extract.ts)) is omitted from MCP `tools/list` unless `AGENT_WHISKER_EXTRACT_URL` is configured (`0` extra tool-definition bytes for default installs; `8` tools when enabled).
2. **`qpdf` 1–4 page slicing**: [`packages/core/src/clairic.ts`](../../packages/core/src/clairic.ts) slices the requested `pages` (`1..4` physical pages) from arbitrarily long library PDFs via `qpdf --empty --pages <source.pdf> <p1,p2,...> -- <slice.pdf>` before base64-encoding to `/v1/systemone`, enforcing the `4 MiB` per-item and `8 MiB` total decoded media limits and blocking cross-origin HTTP redirects.
3. **Loopback-aware privacy tiers**: Remote extraction gateways receive **`open`-tier documents only**; loopback endpoints (`127.0.0.1`, `localhost`, `[::1]`) are permitted up to **`personal` tier** so local Apple Silicon `clairic-flash` instances can extract from personal documents without exposing `sensitive` files; raw file paths outside the library are permitted only on CLI ([`packages/cli/src/commands/extract.ts`](../../packages/cli/src/commands/extract.ts)).
4. **End-to-end live verification**: Verified against a live loopback `clairic-flash-4bit` server (`127.0.0.1:18093`): `agent-whisker doctor` reported `ok extract clairic-flash: 299 ms`, and both CLI `agent-whisker extract <docId> --pages 126` and MCP stdio `library_extract` sliced page 126 from the 130-page `personal`-tier NVIDIA Form `10-K` PDF and returned `"2024-01-28"`, `72.7`, `-4890`, and `null` (`p_null: 1`) in `6` passes (`15` output tokens).
