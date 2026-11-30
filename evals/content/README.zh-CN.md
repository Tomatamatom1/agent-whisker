# 在自己的文档上做内容评测

[English](README.md) · 简体中文

这套工具量的是：文档检索能不能把回答问题的那一段放进前几条结果。用的是你自己的文档，也就是你导入 agent-whisker 的 PDF，以及你针对它们写的问题。它不在 `pnpm run check` 里运行，因为它需要你的文档、你的问题，以及装好的 `agent-whisker` 或一个检出目录。

仓库里只放工具和这份说明。你的问题、文档清单和所有结果都放在仓库之外的目录里；freeze、score、tune 三个工具会拒绝写进检出目录。

## 这些数字有什么用

这套工具要告诉你，也告诉使用你文档库的 agent：怎样设定你自己的指标，怎样调用工具；它还要让你看到，这个项目在你的文档上做不到什么。

- **怎样问。** 同一个问题用几种问法去搜：你自己的原话、英文的另一种说法、agent 会输入的关键词，以及原话加这些关键词。在你的文档库上哪种问法找得到那一段，你就该让 agent 那样问。全文检索按词匹配，所以用文档没有使用的语言提问，几乎找不到东西：agent 得先把问题换成文档里的词。
- **取多少条。** recall@1、@3、@8 和 @50 能看出答案是根本不在候选里，还是只是排得靠后。排名靠后而 recall@50 高，是排序的问题，重排能改善；recall@50 低，就不是排序的问题了。
- **按段落还是按文档。** 探索题比较按段落给出的结果和按文档分组的结果（`group: "document"`）。这适合以收集材料开头的工作，而不是查一个具体事实的工作。
- **要不要重排，阈值设在哪里。** freeze、score、tune 三个工具在保存下来的候选上测量评判模型或重排器，并离线调它的阈值。调出的阈值只对一台服务器上的一个模型版本成立。
- **项目做不到什么。** 检索会返回和查询有共同词的内容，通常是满满一列；词法分数也没有绝对的高低。所以“文档库里没有答案”只能由评判模型或调用工具的模型来判断。`pdftotext` 可能把表格或公式抽取得很差；而且一条命中是一个块，它可能只装下表格所在那一页的一部分。

这些数字不是什么：

- **不是答案的正确率。** 命中只说明返回的块和一行证据有重叠，不说明模型答对了。
- **是相对的，只在一套固定的题目上。** 读过文档的人写的题，比真实的提问容易。要比较的是同一套题在同一个存储上的几次运行，而不是拿你的分数和别人的比。
- **样本小，数字会晃动。** 每一个 recall 数字里，一道题都占 1/n。几道题的差别，先看逐题的名次再相信。
- **上下文小不等于质量好。** 下面的上下文占用字段显示一次检索往上下文里放了多少文本。只有在 recall@3 或核心覆盖相同时，字节少才更好。

## 目录内容

```
evals/content/
  README.md
  tools/
    prepare.py            # 在仓库外建一个工作目录：抽取清单里的每个 PDF，复制题目
    validate.py           # 检查题目格式，以及每行证据是否恰好出现一次（会复制进工作目录）
    run_eval.py           # 每道题用四种问法搜索，并给命中打分
    explore_eval.py       # 测量探索题：要收集的文档盖到了多少
    rerank_eval.py        # 用评判模型重排 50 个词法候选，比较几种排序
    freeze_candidates.py  # 把每道题的词法候选连同标签保存一次
    score_candidates.py   # 用一个模型给冻结的候选打分，保存每个分数（不加 --send 时只演练）
    tune_threshold.py     # 用保存的分数离线调阈值并检查
    probe_context.py      # 用第二套盲写的查询再搜一遍
    probe_rankers.py      # 在同一批候选上，拿本地交叉编码器和评判模型对比
    probe_tables.py       # 存有表格证据的那一页，能不能回答对应的问题
    probe_agent.py        # 让对话模型通过 MCP 服务自己选文档库工具
    corpus.py             # 由标示找到原文件的唯一一处
    test_*.py             # 合成测试（见“测试”）
```

## 需要什么

- agent-whisker：装好的（脚本调用的是 `~/.local/bin/agent-whisker`），或者这个检出目录（`run_eval.py --checkout-cli`；`freeze_candidates.py` 总是用检出目录）。
- Python 3 和它的标准库；`probe_rankers.py --model` 另外需要 `onnxruntime`、`numpy` 和 `tokenizers`。
- `pdftotext`（poppler）。`prepare.py` 和导入时一样，用 `pdftotext -enc UTF-8` 抽取，所以文档必须是 PDF。清单里有一项不是 PDF，或者 `pdftotext` 抽取不了时，`prepare.py` 会指出这份文档，其余文档照样尝试，最后以 1 退出，不写 `manifest.json`。
- 文档要在你写题之前导入到被检索存储的用户文档库里，评测期间不要动它：运行时不要新导入、不要产生新版本、不要重建，因为证据是靠抽取文本里的字节偏移定位的。这里的每个工具都从你的家目录检索，看得到用户文档库，看不到任何已登记项目的文档，所以这套工具只量用户文档库：请在所有已登记项目之外导入这些文档（[CLI 指南](../../packages/cli/README.zh-CN.md#导入)）。
- 一个仓库之外的私有数据目录，由 `EVAL_CONTENT_DATA` 指定（绝对路径）。
- 存放这些文档的文件夹，由 `EVAL_CORPUS_ROOT` 指定（绝对路径），以及它们导入时的标示前缀 `EVAL_SOURCE_PREFIX`（[运行](#运行)）。`prepare.py` 不读这个文件夹之外的任何文件。

## 评测数据目录

```
$EVAL_CONTENT_DATA/
  manifest.jsonl      # 题目涉及的文档
  questions.jsonl     # 段落题
  explore.jsonl       # 探索题（只有 explore_eval.py 用）
  explore_gold.jsonl  # 探索题的金标文档（只有 explore_eval.py 用）
  probe_blind.json    # 盲写的查询（只有 probe_context.py 用）
  probe_agent.json    # probe_agent.py 的任务
```

### `manifest.jsonl`

每行一个 JSON 对象，一个对象对应一份文档：

| 字段 | 含义 |
| --- | --- |
| `n` | 整数，在文件里不重复；题目用它指明自己的文档 |
| `source` | 存储里记录的文档标示，也就是 `agent-whisker ingest --json` 和 `agent-whisker catalog --json` 输出里的 `source`。家目录下的文件，标示是导入时相对家目录的路径，不带 `~/` |
| `group` | 你自己定的分组标示，比如一个文件夹；分数表按它第一个 `/` 之前的部分分组 |

其他字段原样保留。`prepare.py` 会加上 `text`，即工作目录里抽取文本的文件名：`n` 补零到三位，例如 `007.txt`。

### `questions.jsonl`

每行一个 JSON 对象，字段正好是下面这些；`validate.py` 检查字段、长度、数量和证据是否只匹配一次。问题的措辞是否合适、证据是否真的回答问题，需要人工核对：

| 字段 | 含义 |
| --- | --- |
| `id` | 不重复 |
| `doc` | 存有答案的那份文档的 `n` |
| `kind` | 答案的形态：`prose`、`definition`、`number`（正文里的数字或条款号）、`table` 或 `formula` |
| `zh` | 用你自己的话写的问题：中文，至少六个字（见[前提](#前提与尚未具备的部分)） |
| `en` | 同一个问题的英文问法，至少十二个字符，有意避开证据那一行里的词 |
| `agent` | 两到三条英文关键词查询，每条 3 到 80 个字符：一个懂这个领域、但没读过这份文档的 agent 会去搜的词 |
| `evidence` | 一到两个 `{ "contains": "…" }` 对象。每个 `contains` 是从文档抽取文本里复制的一行，30 到 200 字节，在那份文本里恰好出现一次。找到其中任何一个都算 |

怎样写证据行：

1. 在还没有 `questions.jsonl` 的时候运行 `prepare.py`（见下文）：它写出抽取文本和清单，说明还没有题目，然后以 0 退出。打开工作目录里的抽取文本，例如 `n` 为 7 时是 `texts/007.txt`：存储检索的就是这份文本。
2. 复制回答问题的那一行，一个字都不改，不带换行符。如果它出现不止一次，就换一行更长的，或者用相邻的一行。
3. 表格的一个单元格常常单独占一行。只有一个数字的行太短，当不了证据行，也很少只出现一次。这时取表格的标题，或者引出表格的那句话：这道题量的就是能不能找到这张表，而不是那个单元格。
4. 抽取时公式的符号可能被替换。尽量用陈述或说出这个公式的那行文字。
5. 所有题目、查询和证据行都要在第一次检索之前写好，看到结果之后也不要改；否则这套题量的是你的修改。

然后再运行一次 `prepare.py`，这次它也会把 `questions.jsonl` 复制到工作目录；再运行 `python3 -I "$W/validate.py"`，也就是那里的副本。它打印每种 `kind` 的题数、没有题目覆盖的文档，以及最先发现的 40 处违规；有任何违规时以 1 退出。

### 探索题的文件

探索题的答案是一组文档，而不是一行字。`explore.jsonl` 每行一道题：`id`、`type`（`collect` 在几份文档里收集，`find` 找一份文档，`none` 文档库里没有）、`zh`（开始一项工作时你会说的话），以及 `agent`（两到三条英文查询）。`explore_gold.jsonl` 每道题一行：`id`；`docs`，每项是 `{ source, tier, how }`，可选 `same`（逐字节相同的副本或其他版本的标示，找到其中任何一个都算）和 `where`（章节或页码）；`near_miss`，看着相关其实不相关的标示。`tier` 是 `core`（没有它这项工作就做不了）或 `related`（值得一起带上）；`how` 记录这份文档是怎么认出来的：`title`、`search` 或 `firstpage`。

### 探针文件

`probe_blind.json` 的格式是 `{ "<question id>": ["query", …] }`：给部分题目准备的第二套关键词，只看 `zh` 题面、在任何检索之前写成。`probe_agent.json` 的格式是 `[["<id>", "<question>"], …]`。

## 运行

```sh
export EVAL_CONTENT_DATA=/absolute/path/to/your/eval-data
export EVAL_SOURCE_PREFIX=the/label/prefix/of/the/corpus
export EVAL_CORPUS_ROOT=/absolute/path/to/the/corpus/folder
W=/absolute/path/outside/the/repository/work
python3 -I evals/content/tools/prepare.py "$W"
python3 -I "$W/validate.py"
python3 -I evals/content/tools/run_eval.py "$W" "$W/base.json" --state-db /absolute/path/to/store/derived/state.db
```

之后 `$W` 里有抽取文本、清单、题目和 `validate.py` 的副本，以及结果 `base.json`；下面几节也要用它。不再需要时自己删掉。

`--state-db` 是 CLI 实际检索的那个存储的 `derived/state.db`（启动脚本或你的环境设定的 `AGENT_WHISKER_HOME`，没有设定时是 `~/.agent-whisker`）；它以只读方式打开。`run_eval.py` 按你安装时的设置检索，配置了重排就会重排；只想量词法排序，就设 `AGENT_WHISKER_RERANK=off`。它为每种问法（`zh`、`en`、`agent`、`zh+agent`）打印 recall@1/3/8/50 和 mrr@8，并为 `zh+agent` 按 `kind` 和 `group` 分别打印，再把每道题的名次写进输出文件。

`EVAL_SOURCE_PREFIX` 是文档导入时的标示前缀（`manifest.jsonl` 里的标示都以它开头），`EVAL_CORPUS_ROOT` 是现在存放它们的文件夹的绝对路径；文件夹搬了位置，标示也不会变。`prepare.py` 和 `probe_tables.py` 会把 `<EVAL_SOURCE_PREFIX>/<rest>` 读成 `<EVAL_CORPUS_ROOT>/<rest>`；前缀之外的标示、含 `..` 的标示、解析后落到根目录之外的路径（包括符号链接）和不存在的文件，都会被拒绝。不设 `EVAL_CORPUS_ROOT` 时，`prepare.py` 什么都不读就停下，并说明该设什么，因为它会把读到的内容写进工作目录；`probe_tables.py` 则读 `~/<label>`，但只限 `~/<EVAL_SOURCE_PREFIX>` 之内。从搬过的文件夹重新抽取之后，先确认原文件哈希和抽取文本哈希都还和存储里的一致，再相信字节偏移。

### 探索题（可选）

`explore_eval.py` 量的是探索题。它需要装好的启动脚本 `~/.local/bin/agent-whisker`（它没有 `--checkout-cli`），还需要数据目录里的两个[探索题文件](#探索题的文件) `explore.jsonl` 和 `explore_gold.jsonl`：

```sh
python3 -I evals/content/tools/explore_eval.py "$W/explore.json"
```

它把导航文件（目录页、索引）占的结果位置和金标分开计数。导航文件由 `EVAL_NAV_PATTERN` 指定：一个 Python 正则表达式，在每条命中的标示里搜索；缺省是 `(^|/)README\.md$`。

## 怎样算命中

`run_eval.py` 同时报两种分数：

- **严格：** 返回的块的 `source` 是金标文档的，并且它的字节区间和一行证据重叠。JSON 里保留 `rank` 和 `doc_rank`；表格显示 `r@1/3/8/50`、`mrr@8` 和 `doc@8`。
- **同一原文件：** 返回的块所在文档的原文件哈希等于金标文档的，并且区间重叠。JSON 里加上 `hash_rank`；表格加上 `hash@1/3/8/50` 和 `hmrr@8`。去重后的命中在 `also` 里列出的副本也算，名次沿用主命中的；`also` 不带偏移，所以这时返回的 `text` 必须逐字包含一行证据。空结果在两种分数里都算未命中。

哈希取自给定的 `--state-db`：`documents.current_version` 按 `max_tier`、`scope`、`doc_id` 和 `version` 连接到 `versions.source_hash`。这是导入文件本身字节的哈希，不是抽取文本的哈希；文档目录和检索的回答里都没有它。来源没有哈希或有好几个、数据库读不了、`also` 的形状不对，运行都会停下，而不是算作未命中。

`rerank_eval.py` 另外保留一种更早、更宽的分数：任何文档的块，只要逐字包含一行证据就算。它和同一原文件的分数不是一回事，两者不能混用。

两个脚本都只给返回了合法 `hits` 数组的检索打分；空数组算未命中。检索退出码不是零、返回的 JSON 不合法或命中形状不对，运行就停下。所以故障永远不会被算成未命中，也只有完整的运行（退出码 0）才能拿来比较。

## 上下文占用

`run_eval.py` 还会打印 `context footprint by mode (useful = proxy)`。每一列都是逐题数字的平均（比例也是先逐题算，再平均）。返回不到八条时，以实际返回的条数作分母；空结果计为零。

| JSON 字段 | 列 | 含义 |
| --- | --- | --- |
| `n` | `candidates` | 这次检索返回的命中数（不是检索器内部的候选数） |
| `sources8` | `sources8` | 前八条主命中里不同 `source` 的个数 |
| `hashes8` | `hashes8` | 其中不同原文件哈希的个数 |
| `top_source_share8` | `top-src8` | 前八条里出现最多的那个 `source` 的命中数，除以返回的条数 |
| `dup8` | `dup8` | 前八条里文本和更早一条重复的命中数 |
| `dup_bytes8` | `dup-bytes8` | 这些重复文本的 UTF-8 字节数，每重复一次都计入 |
| `bytes8` | `body-bytes8` | 前八条文本的 UTF-8 字节数，包括重复的，不含标题、元数据和 JSON |
| `useful_hits8` | `useful-hits8` | 前八条里按 `hash_rank` 的规则覆盖到证据的命中数（含 `also`），每条只计一次 |
| `useful_bytes8` | `useful-bytes8` | 这些命中的整块文本字节数，包括重复的 |
| `useful_fraction8` | `useful-frac8` | `useful_bytes8 / bytes8`；`bytes8` 为零时为零 |

来源个数和最高占比只数返回的主命中；`also` 只影响证据有没有被覆盖。有用字节是证据覆盖的代理指标，不是正确率：一个块里可能只有一点证据，其余都是别的内容。

`explore_eval.py` 比较五种取结果的方式：`joint8` 和 `joint20`（一道题的所有查询放进一次检索，取前 8 或前 20 条命中）；`each8`（每条查询单独检索，各取前八条，合在一起）；`doc8` 和 `doc20`（在 `joint` 的前 50 条里，每份文档只留第一个块，再取前 8 或前 20 份文档，也就是按文档分组的结果会给出的内容）。每种方式都报告核心和相关文档的覆盖（找到金标文档或它的任何一份 `same` 副本就算）、不同文档的个数、字节数、导航文件命中、来源最高占比和重复字节。它还拿标为 `how: title` 的金标数，去比有多少金标文档的文档目录标题或文件名和查询有共同的词，并数出有多少文档目录条目和查询有共同的词。`none` 题显示文档库里什么都没有时，检索会返回什么。

## 为每条子查询预留名额

`run_eval.py --reserve-per-query <0–50>` 会把 `--eval-reserve-per-query` 传给 CLI：每条子查询在融合候选池里，为只有它找到的候选预留这么多个位置。`0` 是对照（正常的去重回填，不预留）；给出任何值，包括 `0`，都会关闭重排。它改变的是哪些候选进入候选池，不改变融合分数，也不改变每条子查询 50 个的上限。它不是缺省行为，也不通过 MCP 提供。

```sh
export AGENT_WHISKER_HOME="${EVAL_STORE_COPY:?a copy of the store}"
for slots in 0 5 10 15; do
  python3 -I evals/content/tools/run_eval.py "$W" "$W/reserve-$slots.json" \
    --checkout-cli --state-db "$AGENT_WHISKER_HOME/derived/state.db" --limit 50 --reserve-per-query "$slots" || break
done
```

请在一个装好锁定依赖、`PATH` 上是 `.node-version` 所指 Node 的检出目录里运行它；它不会替换装好的 CLI。

## 分数只打一次，阈值离线调

`packages/core/src/rerank.ts` 里的 `RERANK_THRESHOLD = 0.5` 只是读评判模型回答时的缺省值，没有在你的文档库上调过。下面三个工具照 Husain 和 Saha 的 [How To Use Decision Models for Evals](https://hamel.dev/blog/posts/decision-model-evals/) 来做：先定最低要求，再用保存的分数做交叉验证调阈值，然后看分数能不能当概率读，最后权衡成本。调阈值不发任何请求。每个输出都含有段落文本或题号，所以都放在仓库之外的目录里。

1. **`freeze_candidates.py <W> <F> --store <store copy> --mode agent|zh+agent|zh|en`** 用这个检出目录的 CLI，在给定的存储上（`AGENT_WHISKER_HOME`；缺省存储 `~/.agent-whisker` 会被拒绝）把每道题搜一次：带 `--no-rerank` 和 `AGENT_WHISKER_RERANK=off`，取 50 条，按文本哈希去重，保留第一次出现的名次。每个候选有两个标签：`strict`（来源相同，区间和证据重叠）和 `any`（`strict`，或者文本逐字包含一行证据）。它把 `candidates.jsonl`、`pools.jsonl`、`unanswerable.jsonl`（每个候选池去掉 `any` 为真的条目，作为一组文档库答不了的题）和 `freeze.json` 写进 `F`；目录权限是 0700，文件是 0600。检索失败、索引落后、有块被丢掉，或者重排生效了，它都会停下，什么也不写。CLI 最多返回 50 条，所以无答案的候选池不会补齐。
2. **`score_candidates.py <F> --name <arm> --backend gateway|rerank --query zh|en|agent|both [--questions <W>/questions.jsonl]`** 缺省只演练：数出要发多少个请求，估算它们的输入 token。真的发送需要 `--send` 和 `--max-calls N`，发满 N 个就停；花费由你的服务端点决定。端点和模型用 `--url` 和 `--model` 指定（或者 `EVAL_SCORE_URL` 和 `EVAL_SCORE_MODEL`）；bearer 密钥从 `--key-env` 指定的变量里读（缺省 `EVAL_SCORE_KEY`），不会打印，也不会写进文件。`gateway` 发送的内容和 `rerank.ts` 发给[评判网关](../../packages/core/README.zh-CN.md#评判网关)的逐字节相同，每个请求一个候选；`rerank` 发送 `{model, query, documents}`，每道题一个请求。只发送 `open` 层级的段落。分数追加到 `F/scores-<arm>.jsonl`，每行记下题目、候选、分数、输入 token、用时、后端、模型和问法；运行可以接着上次继续，失败的调用下次会重试。分数文件的后端既不是 `gateway` 也不是 `rerank` 时，这个工具和 `tune_threshold.py` 都会停下，并给出文件名和行号。
3. **`tune_threshold.py <F> <scores file>... [--final]`** 按每种 `kind` 留出五分之一的题（固定种子），只有加 `--final` 才在上面评估；其余的题做重复的五折交叉验证。它报告这些内容：排序（按分数重排后的前 3 和前 8，以及和词法顺序比较的胜负）；留不留一段（召回不低于下限的最高阈值，留出部分上的精确率、召回率和 F1，并排列出 0.50 时的同样数字）；能不能说“文档库里没有答案”（有答案的题被错误拒答的数量，以及无答案集上的拒答）；校准（Brier 分数、五组可靠性、在折外拟合的 Platt 缩放）；以及成本。达不到下限的切分记为不可行，下限从不放宽。它写出 `report.json`、`report.txt`（只含数字和题号）和 `review-labels.jsonl`，后者列出分数最高的负例，供人工核对标签。

阈值只对产生这些分数的模型版本成立。打分要用固定的版本号，不要用会跳到新版本的别名；模型换了就重新打分。每一行分数都记有模型名。

```sh
F="/absolute/path/outside/the/repository/agent"
python3 -I evals/content/tools/freeze_candidates.py "$W" "$F" --store "${EVAL_STORE_COPY:?a copy of the store}" --mode agent
python3 -I evals/content/tools/score_candidates.py "$F" --name judge-zh --backend gateway --query zh   # 演练
# 然后：... --send --max-calls <limit> --url <endpoint> --model <version>
python3 -I evals/content/tools/tune_threshold.py "$F" "$F/scores-judge-zh.jsonl"
```

## 探针实验

每个实验回答一个关于这些工具的问题；每个脚本的开头写着它的用法。

- **`probe_context.py <W> <store copy> [--rows FILE] [--candidates FILE]`** 用每道题的 `zh` 原文和 `agent` 查询检索；对 `probe_blind.json` 里的题，再用 `zh` 原文和盲写的查询检索。它按三条规则报告在第 1、3、8、20、50 名之内找到了多少：上面的命中规则、块里含有一行证据，以及在正确的文档里找到所有证据行。`--candidates` 把盲写题去重后的候选保存下来，供 `probe_rankers.py` 使用。
- **`probe_rankers.py <candidates> <out> --model <ONNX directory> | --judge`** 用本地交叉编码器，或者用评判模型给同一批候选打分。评判模型的地址是 `--url`（或 `EVAL_SCORE_URL`），模型是 `--judge-model`（或 `EVAL_SCORE_MODEL`），密钥在 `--key-env` 指定的变量里（缺省 `EVAL_SCORE_KEY`）。它报告证据在深度 10、20 和 50 时的名次，只接受 `EVAL_SOURCE_PREFIX` 之下、`open` 层级、用户作用域的文档。
- **`probe_tables.py <W> <out> --ids ID,… [--ask] [--anchors-only]`** 取出指定的表格题，找出每行证据所在的页。加 `--ask` 时，它把问题连同那一页交给对话模型：一次是 `pdftotext` 的普通输出，一次加 `-layout`（加 `--anchors-only` 时只给证据行）。端点是一个兼容 OpenAI 的 chat completions 地址：`--url`（或 `EVAL_CHAT_URL`）、`--model`（或 `EVAL_CHAT_MODEL`），密钥在 `--key-env` 指定的变量里（缺省 `EVAL_CHAT_KEY`）。
- **`probe_agent.py <store copy> <out>`** 把 MCP 服务的三个文档库工具交给对话模型，让它完成 `probe_agent.json` 里的每个任务：最多四轮工具调用，每轮最多两次。对话端点的设置和 `probe_tables.py` 相同。它把每个任务、三个工具的说明和服务的回答原样发给这个端点，所以存储里只能有 `EVAL_SOURCE_PREFIX` 之下的文档，不能有收集来的会话（运行过 `sessions sync` 的存储会被拒绝），这样你的其他文档和会话都不会被发出去。它显示的是工具能不能被用上、模型怎样用它们，不是成功率。

`rerank_eval.py` 从 `EVAL_SCORE_URL`、`EVAL_SCORE_MODEL` 和 `EVAL_SCORE_KEY` 读取评判模型的设置，只把 `open` 层级的段落发给它，和 core 的重排一样；其他层级的段落不打分，留在原来的位置。没有哪个脚本带缺省的端点、模型或密钥；没有端点和模型时，它会在发出第一个请求之前停下。

## 前提与尚未具备的部分

- **没有示例数据。** 没有示例数据目录，没有替你为 `manifest.jsonl` 挑选文档的工具，也没有起草题目或证据行的工具：这些都要你按上面的说明自己写。
- **只支持 PDF。** `prepare.py` 用 `pdftotext` 抽取；由 Markdown、DOCX 或其他文件组成的文档库，用这套工具现在的样子评测不了。
- **`zh` 必须是中文。** `validate.py` 要求 `zh` 题目含有中文，`en` 和 `agent` 查询不含中文：这套工具是为用中文提问、文档大多是英文的人写的。换一对语言，就得改这些检查，还有 `probe_agent.py` 和 `probe_tables.py` 用中文写的系统提示。
- **用的是安装好的启动脚本。** `explore_eval.py`、`probe_agent.py`、`probe_context.py` 和 `rerank_eval.py` 按 `~/.local/bin/agent-whisker` 这个路径运行它，`run_eval.py` 不加 `--checkout-cli` 时也一样；只有 `freeze_candidates.py` 总是运行这个检出目录里的 CLI。
- **缺省值按一套题设定。** `tune_threshold.py --max-false-refusal` 缺省是 3/124，即一套 124 道题里允许三次错误拒答；请传入适合你那套题的比例。
- **结果归你自己。** 这里没有任何东西会上传；你产生的东西也都不该进仓库：数据目录、工作目录和输出都放在仓库之外。

## 测试

全部是合成的，不用语料、存储、CLI、网络或模型：

```sh
python3 -I evals/content/tools/test_search.py        # run_eval.py 和 rerank_eval.py 的打分，explore_eval.py 的上下文占用
python3 -I evals/content/tools/test_corpus.py        # 由标示找到原文件；准备工作目录
python3 -I evals/content/tools/test_saved_scores.py  # freeze、score 和 tune
python3 -I evals/content/tools/test_endpoints.py     # 端点、模型和密钥的设置；导航文件的匹配规则
```

`test_saved_scores.py` 把 `gateway` 的请求体和 `node` 通过 `rerank.ts` 生成的请求体逐字节比较。

CI 在 `pnpm run check` 之后运行这四个测试，命令是 `python3 -I -B -m unittest discover -s evals/content/tools -p 'test_*.py'`；改了工具之后请手动运行。
