# Field audit on real documents, tokenizer bake-off, and structural defects

[Design notes](README.md)

Recorded on 2026-11-29 against historical commit `6c79346` on `core/governance` (note: the defects cataloged here—including `jieba-wasm` CJK segmentation, `prompt-pointer` segmentation, `yaml` dependency migration, `namedPaths` tightening, batched reranking, and the `256 MiB` PDF source cap—were subsequently resolved in `T15`–`T21`). All probes ran against disposable APFS clones and isolated scratch directories that were deleted after measurement; no private document text is reproduced here.

---

## 1. Real-library stress test (~9,000 documents, ~445 MiB extracted text)

Tested against an isolated clone of a ~9,000-document bilingual reference library (international accounting and auditing standards, multi-volume statutory compilations, long research papers, and SEC 10-K filings) and ~500 agent sessions.

### 1.1 What held up

- **`library_grep` throughput on SSD**: Full-view scan across 9,068 documents (`445.29 MiB` of active blobs, verified by SHA-256 per file) took **1,498 ms** cold and **520–660 ms** warm; folder-scoped scan over 868 standards/papers took **134 ms**.
- **English statutory retrieval and PDF bookmarks**: `qpdf` bookmark extraction populated section outlines on `37/38` statutory volumes (avg 345.9 sections), `73/83` auditing standards (avg 491.6 sections), `73/92` accounting standards (avg 63.8 sections), and `688/875` papers. Direct English queries (`section 8-1 general deductions`, `IFRS 15 B34 B38 principal agent`, `tax consolidation interpretation`, `capital gains event`) placed the authoritative statutory chunk in Top 1–2 within **48–306 ms**.

### 1.2 Defects exposed by real documents and bilingual prompts

1. **`prompt-pointer` (`packages/cli/src/pointer.ts:162-231`) emits cross-word garbage bigrams on Chinese prompts**
   - `candidatesOf` slices contiguous CJK runs into overlapping 2-character bigrams without word segmentation or stopword filtering, and `promptPointer` ranks candidates **rarest session count first** (`sessions === 1`).
   - Because legitimate domain terms (`审计`, `收入`, `分支`, `架构`) appear across multiple sessions while accidental cross-word boundary pairs (`天东`, `吃什`, `录什`, `么审`, `近分`, `看最`, `和架`) occur once by chance, nonsense pairs systematically outrank real domain terms and crowd English identifiers out of the 8-word query cap:
     - Casual chat (`"今天东京天气怎么样，晚上吃什么好呢？"`, 141 ms) falsely triggered with `queries: ["天东 天气 京天 吃什 好呢 么好 晚上 东京"]`.
     - Auditing prompt (`"ISA 240对收入确认舞弊风险假定的rebuttal需要记录什么审计证据？"`, 201 ms) produced `queries: ["险假 舞弊 录什 弊风 么审 对收 计证 入确"]`, dropping `ISA` and `rebuttal`.
   - First cold invocation took **645 ms**, exceeding the 300 ms budget and dropping silently; pure document prompts never trigger because `promptPointer` queries only `sessions`, never `library`.

2. **Financial and statutory table column collapse (`packages/core/src/convert.ts:76`)**
   - `pdftotext -enc UTF-8 <path> -` (without `-layout`) preserves reading order on two-column papers, but collapses multi-column financial statements (e.g. 10-K income statements) and statutory summary tables, detaching numeric cells from their row labels and placing prior rows' percentages directly above later line items.

3. **`inferDocKind` (`packages/core/src/doc-kind.ts:7-31`) misclassifies standards, statutes, books, and appendix-heavy papers as `note`**
   - Classification requires an `Abstract`/`摘要` heading in the first 128 KB plus either `References` in the **last 64 KB** (`text.slice(-64_000)`) or a DOI/`arXiv:` in the first 128 KB.
   - Measured distribution: auditing standards `83 note / 0 paper`; statutory volumes `38 note / 0 paper`; accounting standards `87 note / 5 paper`; academic papers `515 paper / 107 note` (17.2% of real papers—especially long papers/books whose appendices exceed 64 KB after the bibliography—fell back to `note`).
   - Passing `docKinds: ["paper"]` when searching `"ISA 240"` drops hits from **109 documents (846 lines)** to **0**.

4. **Cross-lingual recall gap, multi-volume dictionary dilution, PDF source-size cap, and `grep` hyphenation misses**
   - Pure Chinese queries against English standards (`"资本利得税 50%折扣 持有12个月"`) return 0 statutory hits, filling Top 5 with unrelated Chinese notes.
   - Multi-volume statutes (12 PDFs) dilute glossary lookups behind high-frequency term mentions in earlier volumes.
   - Illustrated textbooks over 64 MiB (e.g. 106.9 MB PDF whose extracted text is < 3 MiB) are rejected upfront by `MAX_SOURCE_FILE_BYTES` (`64 MiB`) in `packages/core/src/extract.ts`.
   - Two-column PDFs contain thousands of hyphenated line breaks (`word-\nword`: 2,189 instances across 16 sampled journal PDFs). `library_search` repairs soft/line-break hyphens in `index-view.ts`, whereas `store.grep` (`packages/core/src/grep.ts`) does not fold `-\n`, silently under-counting occurrences.

---

## 2. Seven-way tokenizer and word-segmentation bake-off

Evaluated on Node 26.13.1 (macOS arm64) over a 4.00 MiB real bilingual subset, 491+ real sessions, and 253 real documents in SQLite FTS5 (`unicode61 remove_diacritics 2`).

### 2.1 Measured performance and index size

| Method | Cold init | RSS delta | Throughput (4 MiB) | FTS5 DB (253 docs) | Runtime dependency |
| --- | ---: | ---: | ---: | ---: | --- |
| 0. Baseline (`t1`: unigram + CJK 2-gram) | ~0 ms | ~0 MiB | 90.29 MiB/s | 11.47 MiB | none |
| 1. Node `Intl.Segmenter("zh-CN")` (V8 ICU) | **6.96 ms** | **+2.14 MiB** | **35.39 MiB/s** | **6.07 MiB (-47%)** | **none (built-in)** |
| 2. `@node-rs/jieba` (Rust NAPI + dict + IDF) | 55.37 ms | +71.19 MiB | **37.51 MiB/s** | 7.09 MiB (-38%) | native NAPI binary |
| 3. `jieba-wasm` (WebAssembly Jieba) | 0.56 ms | +0.06 MiB | 10.92 MiB/s | ~7.09 MiB | pure WASM |
| 4. Google `budoux` (`zhHansModel`) | 0.91 ms | +0.02 MiB | 3.08 MiB/s | — | pure JS |
| 5. `js-tiktoken` (`o200k_base` BPE) | 231.52 ms | +175.23 MiB | 1.28 MiB/s | — | pure JS |
| 6. `@huggingface/tokenizers` (`Qwen3.8` BPE) | 247.35 ms | +198.66 MiB | 1.75 MiB/s | 7.62 MiB (2,997 ms) | pure JS + `tokenizer.json` |

### 2.2 Key findings

- **LLM subword tokenizers (`tiktoken`, `Qwen3.8` BPE) and `budoux` are unsuitable for lexical retrieval**:
  - Pre-tokenization rules split digits individually (`IFRS 15` → `I | FR | S | 1 | 5`, `B34` → `B | 3 | 4`, `240` → `2 | 4 | 0`), shatter technical acronyms (`FTS5` → `FT | S | 5`), attach Chinese particles to nouns (`资产的`, `的控制`), and consume ~240 ms and ~180–200 MiB RSS on cold start. `budoux` corrupts mixed Chinese/ASCII boundaries (`确认舞 | 弊`, `导致SQLite全表删`).
- **Word segmentation eliminates FTS5 cross-boundary false positives while shrinking the index by 38%–47%**:
  - On query `"代理人"`, Baseline `t1` (`代理` + `理人`) ranked a distractor containing `"现时代管理人员"` at **#1**, whereas `Intl.Segmenter` and `jieba` (`cutForSearch`) rejected the false boundary completely and doubled valid multi-word hits on real accounting queries.
- **`Intl.Segmenter` vs `jieba` trade-off, plus a second `prompt-pointer` rarity bug**:
  - `Intl.Segmenter` requires zero dependencies, starts in 7 ms (+2 MiB), and eliminated 100% of false-positive hook triggers on casual Chinese prompts (`0/4` vs Baseline `2/4`).
  - `@node-rs/jieba` / `jieba-wasm` preserves domain compounds better (`递延 | 所得税` and `控制权` vs ICU's `递 | 延 | 所得 | 税` and `控制 | 权`) and provides POS tags plus general-corpus IDF weights, at the cost of package weight (+71 MiB RSS in NAPI or 10.9 MiB/s in WASM).
  - Once garbage bigrams were removed, requiring **both** words of a pair to appear in $\le 5\%$ of main sessions silenced legitimate prompts on active repositories (where project names like `Claude` or `Live2D` appear in $>5\%$ of sessions), and word segmenters split hyphenated tokens (`nana-ios`, `8-1`).

---

## 3. Additional structural and design defects across the repository

1. **`session_read` treats floating-point numbers and JS member expressions as library file paths (`packages/mcp/src/tools/document-sessions.ts:80-182`)**
   - `NAMED_EXTENSION = /\.[\p{L}\p{N}]{1,8}$/u` matches any token ending in a dot and 1–8 alphanumeric characters.
   - Tested on 4 lines of ordinary engineering prose: `namedPaths` extracted **17 non-paths** (`3.25`, `11.18`, `v26.13.1`, `store.grep`, `console.log`, `JSON.parse`, `Object.keys`, `performance.now`, `0.8s`, `Math.min`, `a.length`, `process.env.HOME`, `db.prepare`, `.all`) ahead of the single real path `docs/specs/grep.md`.
   - On coding sessions, the 64-path cap (`NAMED_PATHS = 64`) is rapidly exhausted by decimals and `obj.method` tokens—triggering up to **128 SQLite `documentsAt` queries** per `session_read` call, missing real document paths later in the transcript, and emitting misleading notes such as `"Only 64 of the 200+ files these entries name were looked up in the library."`

2. **Severe codebase weight inversion: installer/doctor outgrew the entire retrieval engine by 3.5x**
   - `packages/cli/src/install/*.ts` + `commands/doctor.ts` + `keystore.ts` total **9,814 lines of TypeScript** (plus ~17,000 lines of 61 byte-for-byte golden CLI fixtures), including a **1,077-line hand-rolled YAML patch parser** (`install/dsh.ts`) and **three duplicated copies of `windowsLaunch` (`cmd.exe` PATH/PATHEXT emulation)** across `core/src/host.ts`, `pi-extension/src/extension.ts`, and `claude-plugin`.
   - By contrast, the entire retrieval, tokenization, exact-grep, and chunking engine (`search.ts`, `tokenize.ts`, `grep.ts`, `session-grep.ts`, `chunk.ts`) totals **2,792 lines**.

3. **Unasked cross-store queries and redundant JSON re-parsing on MCP tool calls**
   - Every `library_search` executes an unrequested `session_search` (`other-store.ts:sessionLine`), and every `session_search` with queries executes an unrequested `resolveProject` + `store.search` (`other-store.ts:libraryLine`), inflating latency and payload size; `lineText` (`other-store.ts:131`) splits queries only on whitespace/punctuation, failing to center snippets on unspaced Chinese matches.
   - `callTool` (`packages/mcp/src/tools.ts:68`) serializes the tool response with `JSON.stringify`, and `withWhisker` (`packages/mcp/src/server.ts:346`, `whisker.ts:52`) immediately runs `JSON.parse` over the entire serialized payload just to splice a cat-themed praise string (`"Purr — your whiskers found tracks..."`).

4. **Unspaced Chinese query explosion and OR-dilution in `buildMatch` (`packages/core/src/tokenize.ts:117-133, 277-287`)**
   - An unspaced Chinese sentence emits every adjacent character pair—including grammar particles and cross-word boundaries (`对收`, `录什`, `什么`, `么审`)—joined by `OR` with equal pair column weights, capped at `SEARCH_PER_QUERY = 50` candidates per subquery. Long conversational documents rich in common pairs crowd out concise technical clauses before reranking.

---

## 4. Proposed next-stage actions (not yet executed)

1. **Fix or gate `prompt-pointer` before any release**:
   - Replace CJK 2-gram sliding windows in `pointer.ts` with Node's built-in `Intl.Segmenter` (zero dependency, 7 ms init) plus a compact Chinese/English stopword set, keep hyphenated identifiers (`[A-Za-z0-9]+-[A-Za-z0-9-]+`) intact, and pair **1 rare anchor ($\le 5\%$)** with **1 specific content term ($\le 20\%$)** instead of requiring both $\le 5\%$.
2. **Upgrade FTS5 tokenization (`TOKENIZER_REV = "t2"`)**:
   - Segment CJK runs via `Intl.Segmenter` (or `jieba-wasm` if compound dictionary precision + POS/IDF is prioritized over zero-dependency constraints) in `tokenize.ts`, cutting index size by ~40%–47% and removing cross-word boundary false hits and `OR` noise.
3. **Tighten `namedPaths` in `document-sessions.ts`**:
   - Reject purely numeric extensions (`3.25`), require either a path separator (`/`, `~/`, `./`, `../`) or an explicit known document/code extension allowlist, so JS property accesses (`console.log`, `JSON.parse`) stop triggering 64–128 wasted SQLite lookups and false truncation warnings.
4. **Decouple PDF source byte limit from extracted text byte limit & add layout-aware table reading**:
   - Raise raw PDF input cap from 64 MiB to 256–512 MiB while keeping `CONVERTER_OUTPUT_MAX_BYTES = 64 MiB` on extracted text; support optional `-layout` page rendering in `library_read` for tabular pages (financial statements and statutory summary tables), and fold `-\n` line-break hyphens in `store.grep`.
5. **Fix `docKind` user trap & freeze installer/doctor churn**:
   - Broaden `inferDocKind` (scan whole text for `References` instead of only the last 64 KB, or recognize statutory/standard structure) and warn in MCP tool schemas that standards/books reside under `note`; freeze further `install`/`doctor` golden-output polishing until core retrieval items above land.
