# @agent-whisker/core

[English](README.md) · 简体中文

core 负责本地存储：存储的身份标识、日志、blob、reducer、作用域与层级检查、导入、文档与会话检索，以及派生索引的重建。它唯一的运行时依赖是 `jieba-wasm`（WebAssembly 中日韩分词），也不加载任何 agent 框架。会话适配器解析本机文件；只有配置了重排服务并且开启了重排时，文档检索才会联系它，只有配置了嵌入服务时才会联系它（[语义检索](#语义检索)）。

其他包通过 `src/index.ts` 中的公开 API 打开和查询存储。只有 core 向日志追加事件。留存的会话历史使用另一个单独的权威数据库。`nudgeStore({ home, nowMs })` 更新 `nudgePath(home)` 返回的文件，既不打开存储，也不获取数据库锁。`storeStamp(home)` 只对 `truth/journal.db`、`truth/journal.db-wal`、`truth/sessions.db`、`truth/sessions.db-wal` 和 `run/nudge` 做 `lstat`，返回一个指纹字符串，不打开存储，也不加锁；界面比较前后两个指纹，判断是否需要重新加载。`Host` 有一个可选的惰性字段 `tty`，只有 `tui` 用到它；MCP 服务的 stdio 不受影响。`store.ingestFile` 按[身份规则](../../docs/architecture.zh-CN.md#存储与检索)确定文件对应的文档，返回 `{ docId, version, status, removed, label }`：`status` 是 `added`、`moved`、`updated` 或 `unchanged`；`removed` 表示该文档已被移除（导入从不恢复它）；`label` 是目录和检索结果里显示为 `source` 的内容。

日志有三个流：`library`、`registry` 和 `trace`；前两个有 reducer，`store.state` 读取项目和文档。追加事件时，其他任何流的事件都会被拒绝。一个数据目录要成为存储，需要有文件 `store.lock` 和目录 `maintenance/`，它们不加锁就会被检查（它们就是锁本身和维护请求的队列）；还要有 `truth/`，它只在持有 `store.lock` 的共享锁时才被检查和打开。`probeStore({ home })` 只用 lstat 检查数据目录和前两者，供不能等待锁的调用方使用。`initCreatesStore(home)` 只读地判断 `initStore` 能否在那里创建存储（路径不存在，或是一个空目录）；CLI、MCP 和服务只在它为真时建议 `agent-whisker init`，其他情况原样转述 `NotAStore` 的消息。`openStore` 重建较旧的派生文件，遇到较新的派生文件则以 `StoreTooNew` 拒绝；规则见[存储兼容性](#存储兼容性)。损坏的数据库是 `Corrupt`。存储中的文件或目录无法打开、读取或写入时（权限、磁盘已满、I/O 错误），无论在打开时、在事务中还是作为 `truth/blobs` 下的 blob，都是 `StorageFailed`，details 为 `{ file, sqlite }`，即 SQLite 的扩展错误码或 errno 码；它的消息保留系统给出的原文，不提任何命令，也不会因此重建、删除或重试任何东西。存储布局见[架构](../../docs/architecture.zh-CN.md)。

## 存储兼容性

- **权威文件**（`store.lock`、`truth/journal.db`、`truth/sessions.db`）：打开时检查 `PRAGMA application_id` 与 `PRAGMA user_version`。高于当前版本时以 `StoreTooNew` 拒绝；`truth/sessions.db` 的就地升级在写事务内完成，不兼容的旧日志格式直接拒绝，不改动磁盘。
- **派生文件**（`derived/state.db`、`derived/index.db`、`derived/sessions.db`）：按版本号、日志身份标识、reducer 名单 `REDUCERS`（记录在投影游标里）与 `TOKENIZER_REV` 校验。较旧或不匹配的派生文件会自动从 `truth/` 重建；较新的版本以 `StoreTooNew` 拒绝（或通过 `index repair` 重建）。
- **文档向量**（`derived/vectors.db`，只有存储做过嵌入后才存在）：和 `derived/index.db` 一样按版本检查，较旧的重建，较新的以 `StoreTooNew` 拒绝，但它的行是对照索引检查的，向量则对照模型、段落模板和代码的版本检查，不随索引一起重建：见[语义检索](#语义检索)。检索从不创建它，发现它不可用时也会不用它继续。`index repair` 在它完好时保留它；它损坏时，或 `index repair --vectors` 要求时，它随 `derived/` 的其余部分一起删除。
- **只追加历史**：重新分类或更新元数据时追加新的 `doc.put` 事件，不改写既有日志行；`truth/blobs/` 下的不可变文件始终以 SHA-256 命名。

入库时把原始字节的 SHA-256 记在 `sourceHash` 中，用于确定版本和识别文件移动；只有提取的文本和大纲需要存成 blob。对于未变的 PDF 和 Word 文档，同一作用域和提取器会复用经过校验的 blob，不再运行转换器。`pruneBlobs({ home })` 在独占维护锁下删除未引用的 blob，包括旧版软件留下的冗余原件；日志中每个版本的文本和大纲都会保留，包括已移除的文档。

转换得到的文档（PDF 等）经一个只增词的视图建立索引，使正确拼写的词能搜到被转换器弄坏的文本：TeX 连字字形、词内的软连字符或零宽空格，以及 `pdftotext` 把小型大写词写成的 `W ILD G UARD T EST`（文档含三处这样的字母对时，也会把它们连起来索引：`WILD`、`WILDGUARD`、`WILDGUARDTEST`）。存储文本、字节偏移和命中显示的内容都不变；Markdown 和纯文本按原样索引。该视图有独立的修订号 `INDEX_VIEW_REV`：其规则变更时 `derived/index.db` 重建一次，会话索引不受影响。

## 评判网关

网关地址（忽略结尾斜杠后，路径的最后一段不是 `rerank`，路径也不以 `/chat/completions` 结尾）只收到前 20 个 `open` 层级候选；检索的 limit 大于 20 时按 limit 取（最多 50 个）。第 20 个之后的候选另外分批发送，每批最多 20 个（发给 Chat Completions 端点时也一样），判官太慢时只会丢掉这些批次；回环地址逐批发送，其他地址同时发送。重排服务自己逐段对照问题打分，所以整个候选池（最多 50 个）都放在它的一个请求里。limit 大于 20 的检索在融合前还会把每个查询的候选读到四倍深。检索发一个批量 `POST` 请求，带 `content-type: application/json`，设置密钥时还带 `authorization: Bearer <key>`。问题取显式给定的问题；未给时取第一个非空查询，但若它只是不带句子标点的纯 ASCII 关键词，而后面有自然语言的查询（含 CJK 字符或 `?` 等句子标点），就改用后者：`["lantern wick", "灯芯怎么修剪"]` 按 `灯芯怎么修剪` 评判。`state.passages` 的每一项对应一个 `noul` 问题；两个候选的请求如下：

```json
{"model":"<model>","state":{"query":"<question>","passages":{"p0":{"document":"<title>","section":"<section>","passage":"<text>"},"p1":{"document":"<title>","section":"<section>","passage":"<text>"}}},"questions":{"p0":{"type":"noul","instructions":"Passage p0 in state.passages contains the information needed to answer state.query"},"p1":{"type":"noul","instructions":"Passage p1 in state.passages contains the information needed to answer state.query"}}}
```

得分分别来自 `answers.p0.noul` 等字段。在段落模式中，等所有请求都答完后，若有至少两个得分达到 `AGENT_WHISKER_RERANK_THRESHOLD`（默认 0.5），网关再发一个 `choice` 问题 `questions.best`，从所有批次中比较最多八个入围段落，并允许选 `none`：每次检索只有一次决选，不是每 20 个一批各决选一次。选中 `none`，或它的概率至少为 0.5 时，所有达到阈值的候选（无论是否入围）都被压到阈值以下，回答为不确定；否则用选择及其概率排列入围段落，选中的段落排第一。文档模式跳过第二阶段。

使用本地 llama-server 时，可将 `#choice` 加在 `AGENT_WHISKER_RERANK_URL` 地址后，例如 `http://127.0.0.1:8788/v1/systemone#choice`。片段不会发往服务器。这样会直接跳过批量请求；多问题批次返回 HTTP 400、413 或 500 时也会切换到相同流程：每个单选问题比较最多十个候选，必要时再进行一次决选；在这里，选中 `none` 且概率至少为 0.8 时，所有晋级候选（不只八个决赛候选）都降到阈值以下，而由 `AGENT_WHISKER_RERANK_CHOICE_URL` 设置的第二阶段仍会运行上面的决选。`doctor` 的单段探测仍发送 `questions.a`，类型为 `noul`。

## 重排级联

另外两个设置加上第二级：`AGENT_WHISKER_RERANK_CHOICE_URL` 和 `AGENT_WHISKER_RERANK_CHOICE_MODEL` 要一起设置，指定一个评判网关，在段落模式下代替第一级，对最多八个过阈值的候选做 `choice` 决选；第一级这时只负责打分。有两种情况第一级仍先跑一轮分片淘汰赛：第一级带 `#choice`，以及多问题批量请求遇到 HTTP 400、413 或 500 后退回到 choice 分片；这时由第二级对淘汰赛的决赛选手做最后裁决。第二级失败或超时，保留第一级的得分。有第二级时，默认时限是每次请求 6 秒、总共 12 秒。第一级是重排服务时，它那一次请求有自己的 10 秒时限，第二级之后只有每次请求 6 秒的时限，没有共享的总时限，所以最坏约 16 秒。第二级只在与第一级同源时才拿到 `AGENT_WHISKER_RERANK_KEY`；在别的地址，它只拿到为那个地址保存的密钥，没有就不带密钥，所以不需要密钥的本机云端代理可以直接用。第一级是重排服务时，第二级只选出冠军，因为重排服务的得分有自己的量纲。

在网关的 `AGENT_WHISKER_RERANK_URL` 后面加 `#parallel`，每个候选单独发一个单问题请求打分，同时最多四个：原版 llama-server 会为批量里的每个问题复制一份提示状态。每个请求如下：

```json
{"model":"<model>","state":{"query":"<question>","document":"<title>","section":"<section>","passage":"<text>"},"questions":{"a":{"type":"noul","instructions":"The passage contains the information needed to answer the query"}}}
```

默认只发送 `open` 段落，发往回环地址也一样，所以本机的云端模型代理拿不到更多内容。`AGENT_WHISKER_RERANK_LOCAL` 设为 `1`、`true`、`yes` 或 `on` 时，`personal` 段落也可以发送，但前提是配置的每个地址都是回环地址（`localhost`、`127.0.0.0/8`、`[::1]`）；`sensitive` 段落从不发送。这个开关打开而有别的地址、它的值既不是开也不是关、只设了选择地址或模型中的一个、或者选择地址是重排服务的地址（忽略结尾斜杠后，路径的最后一段是 `rerank`）时，检索什么也不发送，直接退回，`doctor` 说明原因。`doctor` 两级都探测，分别显示模型和延迟，例如 `d1-2b: 900 ms -> clef-flash-4bit: 2100 ms`。两个本地服务组成的级联：

```sh
AGENT_WHISKER_RERANK_URL='http://127.0.0.1:18189/v1/systemone#parallel' AGENT_WHISKER_RERANK_MODEL=d1-2b \
AGENT_WHISKER_RERANK_THRESHOLD=0.21 AGENT_WHISKER_RERANK_CHOICE_URL=http://127.0.0.1:18190/v1/systemone \
AGENT_WHISKER_RERANK_CHOICE_MODEL=clef-flash-4bit AGENT_WHISKER_RERANK_LOCAL=1 agent-whisker install --apply wrapper
```

## Chat Completions

路径以 `/chat/completions` 结尾的重排地址，例如 `https://api.deepseek.com/chat/completions`，选用评判网关和重排服务之外的第三种格式：检索把问题和候选段落放进一次 Chat Completions 请求（limit 大于 20 时每 20 个候选一次），发给 `AGENT_WHISKER_RERANK_MODEL` 指定的模型（DeepSeek 用 `deepseek-flash`），密钥作为 bearer token 发送，再从 JSON 回答里读出得分。请求不带 `user_id`，所以本机的每次检索共享服务商的前缀缓存；它把固定的说明和段落放在问题之前，所以对同一批候选追问时会复用已缓存的前缀。地址的片段设定推理强度，默认 `#high`：`#none` 关闭推理以求最快回答，`#low`、`#high` 和 `#max` 选择一个档位；片段在发送前去掉。`doctor` 的 `rerank` 一行用同样的说明探测这个端点，顺带预热缓存，并显示模型、延迟和服务商从缓存里提供的提示 token 数（`deepseek-flash (chat): 812 ms, cached 1408 tokens`）；模型名为 DeepSeek 已停用的 `deepseek-chat` 或 `deepseek-reasoner` 时，它会给出警告。其他片段一律不发送，`doctor` 会说明原因。不推理（`#none`）时每次请求限时 8 秒、一次检索总共 9 秒；推理时分别是 30 秒和 35 秒。云端地址不是回环地址，所以只发送 `open` 段落。

从本地级联迁移过来时，在同一次安装里清掉级联的设置：之后的 `install --apply wrapper` 会保留环境里没有设置的每个携带值，而空值会把它删掉。密钥存进密钥库，从不写进启动脚本：

```sh
AGENT_WHISKER_RERANK_URL='https://api.deepseek.com/chat/completions' AGENT_WHISKER_RERANK_MODEL=deepseek-flash \
AGENT_WHISKER_RERANK_KEY='<key>' AGENT_WHISKER_RERANK_LOCAL= AGENT_WHISKER_RERANK_THRESHOLD= \
AGENT_WHISKER_RERANK_CHOICE_URL= AGENT_WHISKER_RERANK_CHOICE_MODEL= agent-whisker install --apply wrapper
```

## 语义检索

文档检索可以再加一个排名列表：与查询在语义上最接近的片段，这样用词与查询不同的段落（另一种语言、换一种说法）也能找到。只有同时设置了 `AGENT_WHISKER_EMBED_URL`（兼容 OpenAI 的嵌入服务的完整地址，例如 llama-server 的 `http://127.0.0.1:8080/v1/embeddings`）和 `AGENT_WHISKER_EMBED_MODEL`，它才会开启；关闭时，一次检索返回的字节与以前完全相同；服务不可用时，它返回词法命中，并带一个说明原因的 `semantic` 字段。只设置了其中一个、地址不是 `http` 或 `https`、模型名含控制字符，都会被拒绝并说明原因，不发送任何东西。请求是一次 `POST`，内容为 `{ "model": "<model>", "input": ["<text>", …] }`，带 `Content-Type: application/json`，不带密钥（需要密钥的云端服务不在这一阶段的范围内）；回答是 `{ "data": [{ "index": 0, "embedding": [<numbers>] }, …] }`，每段文本一个向量，长度相同，至多 4096 个数。数量不符、`index` 重复或缺失、向量长度不一、含非有限数、全零向量，或正文超过 8 MiB 的回答，都会被拒绝。公开文档发往已配置的服务；`personal` 文档只有在 `AGENT_WHISKER_EMBED_LOCAL` 是 `1`、`true`、`yes` 或 `on` 且地址是回环地址时才发送，与重排的规则一致；`sensitive` 文本永远不会发出；开关既不是开也不是关，或打开了但地址不是回环地址，会被拒绝并说明原因。

有些嵌入模型要求在被嵌入的文本前后加上固定的文字，而这一阶段除非设置了两个可选的模板，否则不会加任何东西。`AGENT_WHISKER_EMBED_QUERY_TEMPLATE` 是每条查询发出的文本，`{text}` 处放查询。`AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE` 是每个片段发出的文本，`{text}` 处放片段，另可用 `{title}` 放它的标题行（片段的各级标题用 ` / ` 连接）。未设置或为空时，查询原样发送，片段则是标题行、一个换行和它的文本，所以不设模板时，发出的每个字节和保存的每个向量都与有模板之前相同。模板会去掉首尾空白，至多 512 个字符，不含控制字符，`{text}` 恰好出现一次；`{title}` 至多出现一次，查询模板则完全不能有；其他字符，包括花括号，都按字面处理。违反其中任何一条的模板，或设置了模板却没有设置地址和模型，都会被拒绝，原因里写明变量名，不发送任何东西。模板是在占位符处切开再拼接来填充的，从不对文本做替换，所以含有 `{title}`、`{text}` 或 `$&` 的片段或查询都原样发出；查询长度的限制检查的是查询本身，在套模板之前。各模型的字符串写在它的模型卡里：EmbeddingGemma-2 要求查询用 `task: search result | query: {text}`，段落用 `title: {title} | text: {text}`，E5 一类和 nomic 一类的模型按它们的卡片给出的前缀同样设置（这里没有实测）。在一个资料库上的实测（8,944 个文档、约 370,000 个片段、109 个有已知答案的问题），融合方式相同，granite-embedding-97m-multilingual-r2 不设模板，对比 EmbeddingGemma-2 配这两个模板：一句话的中文问题，前 8 条结果的召回是 0.37 对 0.46，前 50 条是 0.59 对 0.71；一句话的英文问题是 0.53 对 0.61 和 0.85 对 0.87；检索带关键词查询时，前 8 条里两个模型相差不到 0.02，前 50 条里 EmbeddingGemma-2 高 0.04。EmbeddingGemma-2 的向量是 768 个数，granite 是 384 个，所以 `vectors.db` 约大一倍；在那台机器的 GPU 上，第一次嵌入整个资料库约用 2 小时，granite 是 40 分钟。

`agent-whisker index embed`（`syncVectors`）生成向量，存在 `derived/vectors.db`，每个文档一行。一个片段被嵌入的文本是段落模板填入它的标题行（文档标题、不同于标题时的文件名、其上的每一级标题，用 ` / ` 连接）和它保存的文本，而不是索引视图，默认就是标题行、一个换行、再接文本；服务返回的向量先做 L2 归一化，再以有符号字节保存，即 `round(x * 127 / max|x|)`，并附上这些字节的 float32 逆范数，所以 369,000 个片段、每个 384 维，约占 146 MB。`EMBED_REV`（现为 `e2`）记录向量由什么构成；`e2` 还把 `meta` 里的 `dims` 记为向量的确切长度，而 `e1` 的文件可能记的是向量补齐后的宽度，所以这样的文件会被重新生成。一行只在下面几项都成立时才代表一个文档：文本哈希、大纲哈希、标题、来源和片段数与索引中它的那一行相同，且文件的 `meta` 记录的模型、段落模板以及 `EMBED_REV` 和 `CHUNKER_REV` 是当前代码的：词法重建（`index --rebuild`、新的分词器或视图版本）保留所有向量，而文档改动、文件移动、换了切分器、换了模型名或换了段落模板，会在下一次规划时恰好丢弃那些已经不对的向量。段落模板保存在 `meta` 的 `passage` 一行里，只在它不是默认值时才写，所以没有这一行的文件就是用默认值做的，旧存储里已有的向量继续有效，不会重做；查询模板不保存，因为改它不会改变任何已存的向量。`store.vectorPending` 数出按某个模型、段落模板和层级做一次规划还要嵌入多少，不写任何东西，也不创建 `vectors.db`，`doctor` 和 `status` 报告的就是它。`agent-whisker index repair` 删除 `derived/`，但保留完好的 `vectors.db`（`rebuildDerived`，除非设了它的 `dropVectors`，`index repair --vectors` 就会设）：身份或版本不对的、`PRAGMA quick_check` 查出损坏的、或者有一行向量长度与 `meta` 的 `dims` 不符的，随其余部分一起删除；保留之前先把它的日志并入主文件。配置了这一阶段时，修复随后在重建的索引之后把向量补到与索引一致，所以仍然匹配的保留向量不发任何请求，中途停止时已嵌入的部分保留。同步是“规划、嵌入、应用”的循环，每个存储步骤都是同步的，并在询问服务之前关闭：一次规划约 256 个片段，整篇文档为单位，文本按每次请求 16 条、同时四个请求发送；服务连续失败三次，或连续三轮没有完成任何文档，以 `failed` 结束；预算用完或收到信号以 `paused` 结束，已嵌入的部分保留。

服务对它不肯接受的文本，可能以 200 以外的状态码回答。多条文本的请求得到这样的回答，就改为逐条重发，这本身不算服务失败；单条文本得到这样的回答，就在字符边界处截去后一半再发，最多三次。较短的文本得到回答时，它的向量就代表这个片段，该文档被保留并标为已截短：它那一行的 `note` 是 `shortened`，`VectorStatus.shortened` 数出这样的文档，`index status --json` 和 `status --json` 把这个数给在 `vectors.shortened` 里。最后一次截半仍得不到回答时：HTTP 400、413 或 422 把该文档记为 `failed`，附上服务给的原因，在它改变之前不再尝试；其他任何状态码都算服务失败一次，文档留作待嵌入，所以一个对什么都回答 500 的服务器，永远不会把资料库变成一堆失败的文档。没有可用的回答（连不上、太慢、内容不对）算服务失败。因此，面对不接受整块片段的服务器，同步照样完成，那些片段用它们的前一半或前四分之一嵌入；而一个正常工作的服务器在任何长度都以 400、413、422 以外的状态码拒绝的文档，会留作待嵌入：每次同步只用几个请求再试它，等到别的都做完，就以 `failed` 结束并写明原因。`agent-whisker index embed --retry` 把失败的和截短的文档重新变成待嵌入，再嵌入它们；core 的 `retry`（`planVectors` 和 `syncVectors` 的选项）只交给同步的第一次规划，因为若交给每一次规划，一个每次都失败的文档就会被无休止地重试。后台服务从不重试，而 `index repair` 本来就会重做所有向量。

只带 `--embedding` 一个参数启动的 llama-server 会拒绝这样的片段：它对一个 2,000 字节的中文片段回答 HTTP 500，因为它的物理批大小是 512 个 token，而这个片段需要的更多。同步于是用这些片段的前一部分来嵌入，`doctor` 的 `embed` 一行（它也会发送一段编造的、与片段一样长的文本）会说服务拒绝片段长度的文本。用 `-c 8192 -b 4096 -ub 4096` 启动，它就能接受整个片段；这样重启之后，`agent-whisker index embed --retry` 会把截短的文档重新完整嵌入。

`vectors.db` 只保存一个模型、一个段落模板的向量，为另一个模型或模板做规划会删除所有行，所以只有人发出的命令才会这样做：`index embed` 或 `index repair`。文件里有任何一行时，后台服务不动另一个模型或另一个段落模板的向量，并记下原因；由代码的其他版本生成的向量它会替换，因为升级不是两种设置之间的分歧。`AGENT_WHISKER_EMBED_LOCAL` 关闭时的规划仍会丢弃个人文档的向量，所以命令行和服务在这个开关上不一致时，每次都会重新嵌入这些文档：多花时间，但不丢东西。

开启这一阶段的检索，把查询和问题放在一个请求里嵌入（4 秒，取它们向量的均值再归一化），在与词法列表相同的快照里扫描它能看到的文档的向量，在 WebAssembly SIMD 内核（`vector-kernel.wat`，其字节由一个测试与编译后的源码核对）里把每个片段的得分算作有符号字节的点积乘以它的逆范数，再把最好的 50 个片段（深度检索为 200 个）作为又一个列表融合，权重与一条查询相同，即 `1 / (60 + rank)`。这个列表不是子查询：只由它找到的命中，`matchedQueries` 为空，其文本从开头截取，`semantic: true` 标记每个由它排过名的命中。结果在 `semantic` 里说明 `{ applied: true, candidates }` 或 `{ applied: false, reason }`：还没有向量、向量属于另一个模型、段落模板、版本或长度、较新版本写的 `vectors.db` 或已损坏的文件、落后的索引，或服务不可用、太慢（`Host.embedTimeouts`）、回答无意义。进程里不缓存向量，检索也从不创建 `vectors.db`。

## 添加一种文件类型

`src/extractors.ts` 里的 `EXTRACTORS` 为每种文件类型各有一行；CLI 的目录遍历、`doctor` 检查的程序、按页读取和索引视图都由它推出。

1. 加一行：一个从未有任何行用过的名字 `<method>@1`（名字会进入这一行产生的每个版本，所以从不改名，也不重复使用）、没有被其他行占用的扩展名、这一行运行的每个程序（只有缺了也能导入的程序才给 `ifMissing`），有程序时再给一个时限。
2. 写它的 `extract`：返回 `{ markdown }` 或 `{ text, sections }`，相同的字节和程序输出得到相同的结果，并且只通过 `file.run` 运行程序。转换器放在 `src/convert.ts` 里，使用 `runConverter`。
3. 新的错误码放进 `src/errors.ts`；如果它只让那一个文件失败，再加进 `packages/cli/src/commands/ingest.ts` 的 `FILE_LEVEL_CODES`。
4. 在 `tests/fixtures/` 下添加虚构的测试数据，每个程序录下的输出放在文件旁边，命名为 `<file>.<program>.<extension>`，把它们加进 `tests/core/extractor-outputs.test.ts` 的 `successCases`，再把测试报告的新输入的条目复制到 `tests/fixtures/extractor-outputs.json`，不改动任何已有条目。
5. 更新 `tests/core/ingest.test.ts` 里的 `EXTRACTOR_PROGRAMS`；有新程序时更新 `tests/cli/fake-machine.ts` 里的假机器；再更新提到各种文件类型的指南。

要改变已有的一行产生的内容，就用一个新名字加一行；旧的那行保留，这样已存的版本保持原来的含义。

## 接入一个 agent 程序

`src/session-files.ts` 里的 `SESSION_SOURCES` 为每个要收集会话的 agent 程序各有一行；同步、状态、`doctor`、`harness` 的取值和会话概览都由它推出。

1. 在末尾加一行（同步按行的顺序写入）：一个从未有任何行用过的 id，由小写字母和数字组成，它是每个会话 id 的前缀，从不改名；`rev: 1`；目录（`root`：程序在主目录下的默认目录、它的变量，以及 `reading`，即程序自己的源码读取这个变量的值所用的规则）；以及 `keptResults`，写明这个程序自己的网页查询工具，它们的输出会保留在程序的文件里。
2. 在其他读取器旁边写它的读取器。逐行的解析器遇到不认识的行类型返回 `unknown`，遇到认识的类型但缺少字段时返回 `bad`；程序记录了子代理的父会话时，用一个链接函数读出它。程序会压缩已写完的文件时，逐行读取器写上 `compression: "zstd"`，列表器就把 `<name>.jsonl.zst` 当作会话 `<name>.jsonl`。
3. 按程序自己的目录布局添加虚构的测试数据，放在 `tests/fixtures/sessions/<id>/` 下，或者由构造函数在测试时写出，绝不放二进制文件。把 id 加进 `tests/core/session-outputs.test.ts` 的 `AGENTS`、把它的变量加进 `agentEnv`，再加进 `tests/core/sessions.test.ts` 和 `tests/core/compact.test.ts` 里的 `SessionRoots` 字面量。
4. 运行 `tests/core/session-outputs.test.ts`。只有新程序的值可以变（它的状态行、它的根目录、`harness must be one of …` 这条消息、它的测试数据带来的内容）：把它们复制到 `tests/fixtures/session-outputs.json`。其他任何差异都是回归。
5. 更新冻结的 `tests/mcp/tool-definitions.json` 和 `tests/mcp/server.test.ts` 里它的字节预算（`harness` 的枚举变长了）、`packages/mcp/src/instructions.ts` 里关于大小的注释、列出各程序的测试（`tests/cli/doctor.test.ts`、`tests/mcp/sessions.test.ts`），以及提到它们的文字：`session_search` 的描述、服务说明的第一行和各指南。

一行的解析器对文件的处理结果有任何变化时，把它的 `rev` 加一；下一次同步会重新收集按旧版本留存的文件。程序写下、却不是人输入的用户条目，只要从文本看得出来，就不需要新版本也能区分：`hiddenUserPrefixes` 让 harness 标记不出现在检索和读取里，`userOrigins` 在显示时给通知、其他代理的消息或中断标记加上 `origin`（`userOriginOf`，SQL 也调用它），所以 `role: "user"` 对任何版本的留存副本都同样排除它们。解析器自己知道来源时就把它存下来（dsh 的 `rev` 3、Claude Code 对投递给运行中会话的内容的 `rev` 4、Antigravity 的 `rev` 5）。按旧版本留存、源文件已不在的副本不会再被收集，所以 dsh 的 `userOrigins` 仍按固定措辞识别子代理的 `subagent-settled` 通知（`Background subagent <name> finished`，或 `failed`、`stopped`、`cancelled`）；人以这些词开头的请求也会被这样识别。其他代理或队友的消息没有固定措辞，所以在这样的副本里不带 `origin`，`role: "user"` 仍会找到它。

## 同步保留每个程序的什么

对每个程序，同步都保留用户和助手消息的文本（每条取前 32 KB）、每次工具调用的名称和参数（取前 2 KB）、程序自己的摘要，以及它给会话起的标题。工具结果只保留失败的一条和程序的网页查询的输出，都以摘录形式保留。推理、系统消息、开发者消息和图片从不保留，所有保留下来的文本里已知形状的令牌都会打码。

- **Claude Code** 从 `rev` 4 起保留程序投递给运行中会话的内容，每条是它所在那一行的一个用户条目：人在代理忙时输入的提示（没有 `origin`）、后台任务或子代理结束的通知（`task-notification`），以及来自另一个会话或协调者的消息（`agent-message`）。它们以类型为 `queued_command` 的 `attachment` 行出现，也以写明来源的 `isMeta` 用户行出现。其他所有附件、没有上述来源的 `isMeta` 行，以及来源为 `auto-continuation` 的行都不收。行类型 `api-request-route`、`data-flow-records`、`agent-setting` 和 `worktree-state` 属于已知且忽略，所以 `skipped.unknown` 只统计没人见过的格式；`api-request-route` 的 `credential` 字段从不读取。
- **Codex** 从 `rev` 4 起读取它压缩成 `.jsonl.zst` 的 rollout。压缩后的 rollout 沿用它所取代的 `.jsonl` 文件的会话 id，所以存储里原来就有的 rollout 是同一个会话，不再被标为已消失。文件在一个工作线程里通过 `node:zlib` 流式读取，从不解压成文件，也从不整个读入；损坏或被截断的文件会等到它完整再读。`.jsonl` 和 `.jsonl.zst` 同时存在时，读未压缩的那个。条目 `reasoning`、`magpie_reasoning` 和 `tool_search_call` 属于已知且忽略。
- **Antigravity** 从 `rev` 5 起把注入的 `task_notification` 步骤保留为来源是 `task-notification` 的用户条目，把注入的 `agent_message` 步骤保留为来源是 `agent-message` 的用户条目；对由另一个代理启动的子代理，这条消息是它唯一的任务提示。钩子输出、提醒高效工作的文案、空闲通知、客户端清空的步骤、标记步骤 98 和 99，以及客户端自己的错误通知属于已知且忽略；没人见过的注入种类或步骤类型是 `unknown`。输出里有 `Command exited with code N` 且 N 不为 0 的 `run_command` 算失败的结果，所以保留它的摘录。调用的 `Path`、`TargetFile`、`AbsolutePath`、`CommandLine`、`DirectoryPath` 和 `SearchPath` 参数写在其他参数之前，所以长调用被截断时仍保留它们。
