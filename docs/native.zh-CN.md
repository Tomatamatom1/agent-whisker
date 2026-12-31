# 新版设计与检查

[快速上手](../README.zh-CN.md#快速上手) · [English](native.md) · 简体中文

从导入、中英文及混排检索到 CLI 和 MCP 响应都由 Rust 实现。DuckDB 是唯一的存储与查询引擎。运行二进制无需 Node、在线扩展或模型服务。[Node 架构](../archive/node-0.3/docs/architecture.zh-CN.md)记录旧发行版。

## 模块边界

从 Nana 提炼三条做法。每个功能由一个模块负责。有实际状态或资源的地方才规定生命周期。测试从公开入口出发，测量调用者能观察到的结果。

| 责任 | 归属 | 可观察结果 |
| --- | --- | --- |
| 命令行与协议 | [CLI](../crates/cli/src/commands.rs)、[stdio](../crates/cli/src/mcp.rs) | 两者使用[同一套工具定义](../crates/core/src/tools.rs)。一条消息或参数出错只影响本次调用。每帧上限 1 MiB。 |
| 文本转换 | [转换器](../crates/cli/src/convert.rs) | 从标准输入读文件。每个进程拥有独立工作目录和受限环境，时限 60 秒，输出上限 64 MiB。 |
| 检索词项 | [分词](../crates/core/src/lexical.rs) | 索引和查询共用规范化与词干处理规则。带引号的短语回到留存文本核对。 |
| 会话采集 | [文件发现](../crates/core/src/ingest/sync.rs)、[解析](../crates/core/src/sessions.rs) | 文件未变就跳过。普通日志只有旧内容校验通过才续读。新解析的条目变少或原生编号不同，保留旧会话。 |
| 事务 | [本机服务](../crates/cli/src/local.rs)、[存储](../crates/core/src/store.rs) | 采集和手动写入串行执行。每个读请求在事务内核对版本。 |
| 排名与可见范围 | [筛选](../crates/core/src/query.rs)、[排序](../crates/core/src/query/rank.rs) | 截取候选之前应用范围、时间、角色和程序过滤。词项缓存只属于当前快照。 |

## 存储和读取

`whisker.duckdb` 保存来源信息、文档版本、会话条目、项目根目录、排除路径、已遗忘会话标记及倒排索引。详见[表结构](../crates/core/src/schema.sql)。内部用来源编号和从零起算的序号组合出条目键，外部使用文档或会话 ID。`index repair` 可重建词项索引，无法找回丢失的原文行。请保留数据库备份。

数据库仅在初始化时创建。符合 [DuckDB 的进程并发模型](https://www.duckdb.org/docs/current/connect/concurrency)，Unix 上的 `service run` 独占读写连接，其他进程通过权限为 0600 的 `run/db.sock` 提交类型固定的请求。只有命令行能提交写操作。读取走独立连接，查询版本号和取回正文共用同一次事务。提交时原地更新数据与版本号。失败的事务回滚。客户端空闲时不持有数据库锁。没有服务时仍可单独运行命令。

服务为 grep 和按文件名检索会话的扫描请求分配独立的读取连接和有上限的队列。在标准输入输出端，扫描和可能需要 Decision 复核的请求各有一个工作线程，各自最多排队八个请求。只含工单号的检索和其他不符合复核条件的普通检索不进入这两个队列。后发的请求可能先完成，请按 JSON-RPC ID 匹配回复。扫描按互不重叠的条目编号范围读取，按展示顺序保留优先级最高的结果。数量限制只影响返回的行数，计数仍覆盖所有可见命中。

发送带原始 `requestId` 的 `notifications/cancelled` 可取消正在排队或执行的 grep。读取线程分批检查取消信号，本机套接字报告客户端断开时也会停止对应的扫描。写入仍由采集进程提交或回滚。

备份前先停止服务并等待退出。不要丢弃 `whisker.duckdb.wal`，异常停止后需要它恢复已提交的修改。启动时会等待临时的独立读操作释放锁。发出请求后遇到断线不会自动重放写入。

文件导入先检查路径、作用域和排除规则。在 Unix 上检查文件大小、修改时间、设备、文件编号及状态变更时间。标记变化时核对源文件的 SHA-256。相同内容沿用既有文档版本和转换文本。普通会话日志增长后先核对旧前缀再增量解析。压缩日志变化后重新解析。已转存日志复用旧的大小和微秒时间记录。空文件和已截短的日志也记录扫描结果，直到下一次变化才会再处理。

索引先将汉字与紧邻的代码标识符分开，再对拉丁词项应用 96 字节上限。[中文处理模块](../crates/core/src/lexical/han.rs)用每个字符 21 位的整数编码单字和相邻字对，写入同一个 DuckDB 文件内的 [han_postings](../crates/core/src/han.sql)。查询在常用疑问词附近切分，降低孤立单字的权重。附加的字词不影响英文长度统计。

普通查询使用 [zhhz](https://docs.rs/zhhz/0.8.2/zhhz/) 内嵌的 OpenCC 字表归并常见简繁字形，可能合并不同字义。它不做跨语言翻译或地区用词转换。带引号的中文短语必须在同一留存字段内逐字出现，包含标点和字形。结果保留原文 UTF-8 偏移。横跨两个存储片段的短语可能漏检。

已有 Rust 版数据库用 `index upgrade` 在一个事务中读取当前有效的片段，增加汉字表和混排中缺少的拉丁词项。原数据库文件、来源编号、版本、原始文件和英文索引都保留。提交前读请求继续使用上一代数据。`index status --json` 报告 `index.han`。升级成功后重跑不会增加记录。MCP 不会触发迁移。升级后请使用新版写入，旧程序无法维护汉字表。

倒排记录分批按词项排序写入。英文 Snowball 词干处理覆盖常见词形。每个不同的关键词只计一次，少见词和 `parseHTTPResponse` 等标识符权重更高。覆盖程度相同时再按 BM25、标题和角色权重排序。带引号的短语须在同一段落或条目中出现。要查带标点的原样文本，可使用固定文本 grep。

单个问法下，`library_search` 和 `session_search` 的 `score` 表示 0 到 1 之间的加权词项覆盖率。未加引号的中文查询中，如果一个字对的两个字已由前后命中的字对覆盖，便不再报缺词。相邻字对本身仍参与排序。`missing` 只列出未覆盖的连续片段，因此覆盖完整时分数仍可能低于 1。统计范围包括整段索引正文和适用的章节标题、文档或会话标题，可能超出可见摘录。多种问法下，`score` 是倒数排名融合分数，`matched_queries` 标明贡献结果的问法。默认每个会话最多返回三条。如果库中缺少问题所需的信息，部分匹配的结果仍可能与问题无关。

在排序结果里，版本哈希、字节数和分块数均一致的副本，同一段落只占一个名额。先筛选和评分，因此仍能按标题找到特定副本。目录和 grep 保留所有可见路径。

读取达到正文预算时返回 `next`，把它传给 `from`。若还有 `next_offset`，把它传给 `offset`。在文档更新后读取命中内容，使用 `docs` 里的版本。

列举时保持筛选条件不变，把 `next` 传给 `after`，可以修改 `limit`。重新从第一页查询时才能看到新收录的会话。同步期间读取器保留最近的会话顺序，最多 64 份列表，共计不超过 131,072 个 ID，单份上限为 32,768 个。每一页都重新检查可见范围。缓存淘汰或服务重启后若无法恢复原顺序，重新从第一页开始。有原始请求时，Codex 的附件和语音会话用它作标题，保留原始条目。

`library_catalog` 的 `count_by` 设为 `folder` 或 `both` 时，`limit` 控制每页文件夹数量，默认 50。遇到长路径会减少条数，把文件夹统计表控制在约 12 KiB。可查看 `total_folders`、`truncated` 和 `next`。每一页的 `count` 和可选的 `by_kind` 均统计整个筛选范围。

## 一次调用检索

[Pi Codemode](https://docs.earendil.com/pi/latest/codemode) 运行脚本，把脚本的输出交给模型。[Pi 的 MCP 适配器](https://docs.earendil.com/pi/latest/mcp)把工具的完整返回交给脚本。[示例](../README.zh-CN.md#在-pi-中调用一次)只需一段脚本和一次嵌套的 `tools/call`。服务描述会在建立连接前提示入口。成功时 `structuredContent` 和 `content[0].text` 中的 JSON 数据相同。使用前检查 `isError`，脚本只返回一份。

[检索模块](../crates/core/src/query/retrieve.rs)只刷新一次读取快照。文档与会话在各自可见范围内排序，再通过[滑动窗口](../crates/core/src/lexical/window.rs)统一比较两类正文的加权词项覆盖率。原词优先于同词干变体，同分时优先选择较短的跨度。自动摘要、工具名清单、助手报告里逐字复述工具查询参数的内容会降低优先级。询问决策原因时，会优先在最相关引文之后补充原始对话。仅标题命中不能作为依据。引号内的词需要顺序相邻。含数字、下划线、加号或井号的词在规范化后必须命中。明确写出的工单编号还须在引文中出现。两类来源的词项覆盖相同时，优先在前面展示两类。忽略空白和大小写后，引文与相邻对话都相同的只保留一份。

- `corpus` 可以选 `all`、`library` 或 `sessions`。默认搜索可见文档和主会话对话，排除自动通知。`project` 同时限制两类来源。指定 `role`、`harness`、`subagents`、`since` 或 `until` 后只检索会话。`subagents: true` 纳入子会话，命中时返回 `subagent: true` 和已知的 `parent`。用 `include_notices: true` 查询对话和父会话收到的报告，用 `role: "all"` 还可纳入工具调用。这两个选项都只检索会话。可用 `searched.subagents` 和 `searched.notices` 核对实际范围。`except_session` 跳过指定会话。
- `session` 接受库内编号或唯一的原始会话编号。MCP 的 `cwd` 按绝对路径选择目录和子目录，不能与 `project` 共用。这两个筛选参数都会把检索范围限定在会话内，与其他条件取交集。指定子会话编号也须显式开启 `subagents: true`。CLI 的全局 `--cwd` 设置工作目录，配合 `--project` 限定项目。
- `generation` 标识已发布的快照。`searched` 给出范围内的来源数量。`synced` 可用时给出会话同步时间。文档引文用 `doc`、`chunk` 和 UTF-8 字节半开区间 `[start,end)` 定位。`docs` 提供来源和 `version`。会话用 `session`、`at`、`offset`、`who` 和 `time` 定位。可选的 `context` 来自同一会话，遵守同样的筛选条件。
- 寻找相邻对话时可以跳过最多八条工具事件。检查下一条用户消息里常见的中英文纠正用语，仍可能遗漏后续决定。使用前请比对发言人、日期和当前资料。
- 中文问题可从相邻列表或相关段落补全规则。若靠前的引文提到具体错误标识符或另一种表述，最多再补一条同文档内含有相同文字的引文。`related_by` 标出共有文字。这条引文本身也必须命中原查询。
- `coverage` 描述首条引文。`all_terms` 表示引文覆盖了全部有效查询词，汉字可由重叠的字对覆盖。`partial` 会用 `missing` 列出缺词。`none` 表示在有限候选中没有找到符合条件的引文。`budget` 表示首条结果超过预算。这些值无法证明事实准确或资料完整。
- `limit` 默认六段。`max_bytes` 默认给紧凑 JSON 对象 4096 个 UTF-8 字节，包含出处和相邻对话，协议外层和 pi 脚本头另计。`budget_limited` 表示受这个上限影响有内容省略。查询会话元数据时请使用独立的受限分析工具。

## 会话证据实验

命令行与标准 MCP 配置默认关闭下列选项，可在一次调用中组合使用。它们共享同一读取快照，遵守已有项目、时间、角色和来源限制，不向集合写入数据。引用仍以入库时脱敏、裁剪后的留存正文为准。

- `evidence` 在会话命中的 `context` 中加入独立定位的引文。`relation` 的 `possible_answer` 或 `possible_change` 等值表示可能的关联，判断旧决定是否已被推翻前应核对作用范围。会话 ID 取自父命中，每段引文有独立的 `at`、UTF-8 字节 `offset`、`who` 和 `time`。同一条消息内的更正可与主引文共用 `at`。前两条命中若包含用户请求，还可从之后 384 个位置内的最多 96 条短对话中找相关问题与短答。可能漏掉同义改写，也可能混入相近话题。
- `context_limited` 表示整组上下文超出预算。有余量时，`context_at` 列出可以通过 `session_read` 回读的位置。`cut` 为 `retained` 表示入库时已裁剪，回读不能恢复丢失的原文。
- `windows` 在选择引文前增加一路会话候选。它对相邻两段组成的重叠窗口评分，长篇连续正文按句子分组，短消息照常参选。词项统计仍按原消息计算。常规窗口最多检查 512 条词法候选，时间线扩展可再抽样 16 条，共用 2 MiB 正文评分预算。达到上限时报告 `window_limited`。这是有界近似检索，无需新表、回填、云服务或持久化分数。
- `rephrase` 由调用方提供第二种说法，仅补充会话。原结果优先，补充组标有 `via: "rephrase"`。若首条来自第二种问法，`coverage_query: "rephrase"` 指明 `coverage` 和 `missing` 的计算依据。首页已满时可能没有补充结果。原问题包含数字、下划线、引号短语等必需词时不可使用，仅检索资料库时也会拒绝。

[证据评测脚本](../scripts/bench-evidence.py) 使用发布版本、临时库和实际 MCP 输出，对比[混合话题](../evals/dialogue/topics.json)、[40 组短答](../evals/dialogue/replies.jsonl)及 9 道长消息干扰题。短答题未取齐时，脚本最多再回读一次，每次只统计一份紧凑 JSON 结果。合成用例用于测量原话是否出现，无法推算真实任务成功率或模型 token 节省。

```sh
python3 -I -B scripts/bench-evidence.py --binary target/release/agent-whisker
```

### 候选选择与开销

同一份快照中的检索分四步。即使原有返回还有空余字节，扩大可选范围也可能找回被漏掉的原话。

| 阶段 | 使用的模型 | 保留的约束 |
| --- | --- | --- |
| [倒排索引](../crates/core/src/query/rank/cache.rs) | 一个来源对应连续的条目编号区间。首次检索单个来源时把区间交给 DuckDB。已有全局缓存时用两次二分查找截取对应范围。 | 小范围缓存不能回答更大范围的查询。角色、时间和可见性继续逐项检查。 |
| [候选排名](../crates/core/src/query/rank.rs) | 共用一次词法打分。短语校验通过后再计算排名，同时产生有来源配额的列表和更宽的窗口列表，重排时复用已定位的范围。 | 补充抽样不改变原有候选的排名和倒数排名分数。 |
| [会话时间线](../crates/core/src/query/retrieve/timeline.rs) | 轮流补充更正、直接请求、结果、其他陈述、最初请求和旁支话题。 | 只补同一主会话内完整匹配的候选。带有冲突工单号的消息、入库时已裁剪的正文和通知不能成为新增主引文。 |
| [组合选择](../crates/core/src/query/retrieve/packing.rs) | 在完整引文组里最大化证据评分，同时限制条数和序列化字节。 | 保护首条以及已经完整展示、被识别出的直接问答与更正。 |

读取器按最近最少使用的顺序淘汰缓存，最多保留 50 万条倒排记录和 2,048 个键。数据版本或数据库文件身份改变时缓存失效。窗口结果仅在单次查询内复用。先查单会话再首次查全库，后者仍可能需要读取全库索引。

时间线扩展用于同时开启证据和窗口的 `balanced` 与 `compact`，限主会话对话，且返回上限至少两组。只有一个查询词时需指定会话或含必需键。非引号检索的已排名记录集中于同一会话且超过窗口上限时，按说话人、匹配词集合和词法分数分层，从每层两端抽取，额外最多 16 条只竞争后续位置。常规窗口超限仍会标记 `window_limited`。这是近似召回。泛搜跨多个工单时跳过时间线。反复出现、只有计数变化的助手模板不作结果信号，归一化仅用于选择，不改写或删除留存正文。

[长会话基准](../scripts/bench-recall.py)统计取齐的题数、原本取齐后来漏掉的题数，以及由必需块和固定首块的数量得到的上限。该上限未计字节成本。[开销基准](../scripts/bench-paths.py)在同一合成库上按旧、新、新、旧的次序启动服务，除同步时间和数据版本外，逐项检查结果一致。通过 `--baseline` 指定旧版可执行文件。两项测试都用离线 `evidence` 配置和合成数据。

```sh
new=target/release/agent-whisker
python3 -I -B scripts/bench-recall.py --binary "$new" --baseline "$OLD"
python3 -I -B scripts/bench-recall.py --binary "$new" --baseline "$OLD" --long --seed 921
python3 -I -B scripts/bench-recall.py --binary "$new" --baseline "$OLD" --transfer --seed 5017
python3 -I -B scripts/bench-paths.py --binary "$new" --baseline "$OLD" --repeats 48
```

### 按字节预算选择证据

`packing` 可选 `ranked`（命令行和标准 MCP 默认）、`balanced`（evidence 和 Decision 配置默认）或 `compact`（显式选择）。后两种会开启 `evidence: true`。单独传 `evidence: false` 即可恢复按原排序选择。均衡模式仅在字节或候选位置不足且证据评分提高时换组。紧凑模式在空间充足时也会尝试缩短返回结果。问答没有后续进展时，保留均衡模式的上下文。`budget_limited` 表示遇到字节限制，因此紧凑模式没有这个标记时也可能省略部分材料。

[选择器](../crates/core/src/query/retrieve/packing.rs)从同一份读取快照选取最多 12 个候选组，调用方可以要求更少的返回组。它仅处理单个主会话，首条需覆盖全部有效查询词且未因预算丢失上下文。混合来源、通知和子会话保留原排序策略。首组、已完整展示且识别出的更正和直接问答固定保留。固定首组后，至多检查 2,048 个组合，必须同时满足 `limit` 和 `max_bytes`。成本计入 UTF-8 JSON 转义、分隔符和元数据。保留组的相对顺序不变，补充候选可进入后续位置，引文保留原字节及出处。

评分优先考虑最近的更正、直接问答、其他更正，以及在答复和更正之后出现的进展。英文词干和中文词对用来识别旁支话题。证据同分时，均衡模式优先保留原排名靠前的内容，紧凑模式优先节约字节。不同任务可能用相同的词，进展也可能没有验证结论。评分规则下的精确最优无法保证语义判断正确。Decision 复核和补充改写仍可能改变最终返回。

[离线对照](../scripts/bench-packing.py)固定首条、候选数量和引文宽度，检索结束后才用标注独立穷举，求出覆盖全部指定原话所需的最少字节。默认忽略首尾空白，每一段引文仍按原位置逐字节核对。`--strict` 还要求保留首尾空白。`--iterations` 检查重试、反转与未完成任务。`--stress` 改变顺序、长度、格式，去掉工单号，改用会话编号限定范围。变体复用了合成题材。

```sh
python3 -I -B scripts/bench-packing.py --binary target/release/agent-whisker
python3 -I -B scripts/bench-packing.py --binary target/release/agent-whisker --iterations
python3 -I -B scripts/bench-packing.py --binary target/release/agent-whisker --stress
```

可选的[离线评分实验](../scripts/bench-semantic.py)只读固定合成数据和本地模型文件。独立环境需要 NumPy、ONNX Runtime 和 tokenizers 0.22.2。将[固定版本的 multilingual-e5-small](https://huggingface.co/intfloat/multilingual-e5-small/tree/614241f622f53c4eeff9890bdc4f31cfecc418b3) 的 `tokenizer.json` 以及 `model.onnx` 或 `model_qint8_avx512_vnni.onnx` 放在同一目录。脚本会验证文件哈希，对比单句向量、整轮向量和人工改写，再试用一问或两问选句。实验未使用 Spotlight，撰写人工改写时已知题材。

```sh
python3 -I -B scripts/bench-semantic.py --binary target/release/agent-whisker --model-dir "$MODEL_DIR" --precision fp32
```

## Decision 网关

在 stdio 进程的环境中设置 `AGENT_WHISKER_MCP_PROFILE`。默认的 `standard` 保留原有离线行为。`evidence` 和 `decision` 都默认启用 `windows=true`、`evidence=true` 和 `packing=balanced`，单次查询可覆盖。用 `AGENT_WHISKER_MCP_LABEL` 在工具说明中标明资料库，用 `--home /绝对路径 mcp` 固定库路径。改完后重新连接。

`decision` 配置的 `retrieve` 默认允许复核。**检索主题和追问可能带有个人信息。** 传 `decision: false` 即可离线。只在 MCP 进程的环境里配置网关。工具参数不能修改地址、模型或凭据。命令行检索、采集和其他工具都保持离线。

| 变量 | 含义 |
| --- | --- |
| `AGENT_WHISKER_DECISION_URL` | 完整的 POST 地址。使用 HTTPS，明文 HTTP 仅允许 `127.0.0.1` 或 `[::1]`。不允许用户信息、查询参数、片段或重定向。 |
| `AGENT_WHISKER_DECISION_MODEL` | 网关接受的模型或路由标识。地址和模型都没有内置值。缺一项就保留本地结果。 |
| `AGENT_WHISKER_DECISION_API_KEY` | 可选的 Bearer 令牌。按服务器进程注入。 |
| `AGENT_WHISKER_DECISION_PROTOCOL` | 默认 `systemone` 使用 `state`。`decisions` 使用 `input`。两者都要求下面的键值映射协议。 |
| `AGENT_WHISKER_DECISION_CACHE_SECS` | 默认 0，下一次请求即可跟随路由切换。固定模型可设为 1 至 60 秒。 |

请求是 JSON 对象，包含 `model`、文本和 `questions`。问题以 `q1` 等命名，每项有 `type: choice`、`instructions` 和 `criteria`。多候选时另有 `pick`。响应的 `answers` 须按相同名称逐项返回 `type: choice`、所选的 `choice` 和包含全部标签的 `probabilities`。响应的 `model` 可省略，也可以是路由解析后的模型名。仅支持这种结构化选择，普通聊天接口或列表形式的响应无法直接使用。旧 `jev` 配置名仅用于兼容，迁移时请换成 `decision` 并提供网关。旧版密钥和供应商文件不会被读取。旧客户端的 `jev: false` 仍会关闭复核。

1. 仅复核首条完整命中的主会话用户发言。改写检索、包含通知或子会话、指定非对话角色、关闭证据、仅查文档时跳过。读取事务在同一来源、同一版本和时间范围内取得本地结果与候选问答。双语台词 JSON 中可唯一定位的最后一句中文字幕也可以作为追问，字节偏移指向原记录。
2. stdio 进程从查询中去掉工单号，过滤明显的凭据、路径和标识符。这些过滤不能识别所有隐私。一次请求只包含剩余主题（最多 96 个 UTF-8 字节）和一至六条助手问句（每条最多 240 字节）。用户答复、原始请求记录、会话 ID、索引中的文件名、工具记录及文档正文留在本机。追问本身可能复述私密信息。网络等待前已结束数据库事务。
3. Decision 逐项判断是否继续原操作。多候选时同一请求另做一次可选“都不符合”的单选。首项同操作概率至少 0.60，次项低于 0.60，差距至少 0.15。多项单选还须选中同一项且概率至少 0.80。这些阈值来自实验，模型仍可能混淆同一对象的不同操作。历史内容不能用作授权。
4. 命中后在原字节预算内成对加入两条留存引文。空间允许时 `decision` 会报告 `matched`、`abstained` 或 `unavailable`。弃选可以移除较弱的字面关联。网关未配置、响应异常或网络失败时保留本地结果。HTTP 超时为 1.8 秒，响应上限为 32 KiB。启用缓存后，单个连接可按库版本、会话、位置和请求的摘要复用最近 16 次有效选择或弃选。评分和摘要均不落盘。

用 `python3 -I -B scripts/bench-decision.py --nana` 检查离线回退。加 `--live` 并通过环境或 `--url`、`--model` 配置网关，可发送合成的主题和追问。省略 `--nana` 使用 Claude 日志，加上则使用 Codex 双语台词。`--transfer` 使用另一组不同语言和候选数量的样例。脚本在临时库中核对测试原文、`session_read` 和最终引文。

## 追踪用户更正

`retrieve` 的 `trace: true` 会启用 `evidence`。限主会话对话，不与改写、通知、子会话或纯文档检索合用。首条命中覆盖全部查询词后，在已选中的最多三组直接问答后各检查 24 个位置。每组 `revisions` 最多包含三条明确以更正词开头的短用户原话。`revises_at` 指向同一会话前一条答复或更正，`possible_revision` 表示可能有关。遇到新问题、普通用户发言、明显的主题变化或范围边界即停止。保留原答复，空间不足时尽量标记 `trace_limited`。间隔较远的候选问答不参与追踪。

## 会话分析

`session_tools`、`session_files`、`session_failures` 和 `session_sql` 共用一次读取事务内的范围筛选。可传 `harness`、`session`、`parent`、`except_session`、`cwd` 或 `project`、`subagents`、`since` 和 `until`。默认为所有启用的宿主，包含子会话。时间区间左闭右开，按对应记录的时间筛选。会话表使用与区间相交的会话。相邻消息也受时间筛选。

这四个 MCP 工具在 `structuredContent` 和文本结果中返回同一份 JSON，取其中一份即可。前三个工具支持 `tool` 精确名称筛选，忽略大小写。默认返回 20 条，最多 100 条。把 `next_skip` 传给 `skip` 继续，跨页时库有变化可检查 `generation` 并重查。工具调用和失败从新到旧，文件历史从旧到新。失败默认返回后续 3 条可见记录，`context` 可设为 0 到 5。用 `session_read` 在 `call_at` 回看参数，在 `failure_at` 看失败信息。

在 `session_failures` 传 `trace: true` 或运行 `agent-whisker sessions failures --trace --json`。同一轮内根据唯一调用 ID 配对，在失败记录前后各最多查 64 个位置。重试须具有相同的完整留存请求和路径操作集合。`attempts` 和 `changes` 各最多六项。`same_path` 表示同一路径，原请求没有结构化路径时用 `intervening` 表示期间的文件操作。`retry_returned` 仅表示重试有返回且未记录错误。`failed_again` 表示再次失败，`no_retry_observed` 表示范围内没看到相同重试，`inconclusive` 或 `unlinked` 表示证据不足。不能据此证明具体改动修好了故障。[分页基准](../scripts/bench-failures.py) 用 `--baseline` 和 `--binary` 分别指定旧版和新版，核对默认行和重试位置。

文件名按调用所在工作目录解析，查询时相对路径按当前目录解析，不跟随符号链接。支持路径参数、补丁中的增删改和移动，单次调用最多 256 条路径和动作组合。只在对话里提到的路径仍用 `session_search` 的 `file` 筛选。新记录在裁剪文本前提取路径，不保留正常返回正文。`returned` 表示收到了未标记为失败的返回，`failed` 表示明确记录的错误，`unknown` 表示证据不足，`ambiguous` 表示 ID 重复。不能据此证明文件确实被修改。

`index upgrade` 从旧正文补建[工具索引](../crates/core/src/activity.sql)。`sessions link-tools` 仅处理完全缺少调用 ID 的会话。核对原始文件位置、时间标记、会话身份后，逐条比对工具序号、类型、时间和留存正文。部分 0.3 版会话保留了额外的网页返回。遇到这些序号错位的转存记录，只有两侧都能按时间、类型和完整正文唯一匹配的条目才会补回 ID。重复的 ID 保持未关联。整个过程只更新工具元数据。缺失、截断或转换格式不同的旧日志可能无法补齐。操作不会重建文档或修改已留存正文。可用 `index status --json` 检查 `index.activity`。

### 只读 SQL

CLI 用 `sessions sql 'SELECT …'`，MCP 用 `session_sql({sql: "SELECT …"})`。以下视图都带 `session`、`harness`、`cwd`。位置从 0 开始，时间为 Unix 毫秒。

| 视图 | 其他字段 |
| --- | --- |
| `sessions` | `native_id`, `subagent`, `parent`, `first_ms`, `last_ms`, `entries` |
| `messages` | `at`, `ts_ms`, `role`, `origin`, `clipped`, `bytes` |
| `tool_calls`, `failures` | `at`, `ts_ms`, `tool`, `call_id`, `status`, `call_at`, `failure_at`, `result_ms` |
| `file_history` | `tool_calls` + `file_path`, `action` |

`SELECT * FROM tool_calls LIMIT 1` 可查看列名。允许一个视图上的列、`*`、`AS`、`count`（含 `count(DISTINCT session)`）、`min`、`max`、`sum`、`avg`、`WHERE` 比较和 `IS [NOT] NULL`、`AND`、`GROUP BY`、`ORDER BY` 与 `LIMIT`。字面量支持整数、布尔值和单引号字符串。最多 16 个表达式、16 个比较、8 个分组字段和 8 个排序字段。默认 100 行，最多 200 行。返回 `truncated` 时请缩小范围。行数据预算 64 KiB，查询执行超过 5 秒会请求中断。

[解析器](../crates/core/src/query/analysis/select.rs)按白名单重新生成查询，值通过参数绑定。原始输入不会直接送给 DuckDB。禁止连接、子查询、脚本、任意函数、写操作、内部表、原始正文和文件访问。查询走独立扫描队列。

## 会话归档

`sessions archive` 和 `sessions restore` 只能在 CLI 运行。归档保存已收录且仍能读取的原始会话日志，包括选中会话已知的后代。它不含外部附件实体、项目工作区、未收录的客户端状态或独立数据库。Antigravity 的原件指提供给 Whisker 的 JSONL。恢复会生成原始文件并重建可检索记录，不会启动客户端或续跑任务。

[归档格式](../crates/core/src/ingest/backup.rs)使用带版本的 zstd 流，包含相对文件名、会话身份、文件长度、修改时间、原始字节和 SHA-256 校验。校验用于发现损坏，不能证明来源可信。最多 10 万份日志，单份上限 4 GiB，文件合计上限 64 GiB。恢复时还会应用原有会话解析限制。目标父目录必须存在。校验和路径检查在私有临时目录内完成，索引通过同一事务写入。冲突、损坏、禁用宿主或遗忘标记都会拒绝恢复。文件发布与数据库提交分属两个系统，进程异常退出后可能留下独立日志目录，请先核对再重试。

## 采集边界

- 日志目录使用 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`PI_CODING_AGENT_DIR`、`PI_CODING_AGENT_SESSION_DIR` 和 `DSH_HOME`。也可以给单个宿主指定目录。Antigravity 接受每会话一份导出的 JSONL，字段为 `session`、`cwd`、`timestamp`、`role`、`text`。新版不直接读取 Antigravity 自身的数据库。
- 单条消息最多保留 32 KiB，摘要 64 KiB，工具调用和已记录的失败各 2 KiB。已知令牌格式在截断前遮盖。成功的工具输出和推理块不保留。统计只覆盖采集到的事件。按日统计使用 UTC，仅含日期的筛选条件按本地零点解释。
- 路径范围控制检索结果，数据库本身的访问由操作系统管理。已移除的文档可以恢复。`sessions forget ID --yes` 移除留存会话和直属子会话，同时写入后续同步所需的排除标记。这两种操作都不保证擦除磁盘旧块或备份。
- `sessions wait` 等待已提交的变化。请运行 `service run` 或在其他进程同步。MCP 客户端通过服务描述发现工具，无需另装提示钩子。

## 一次返回能回答多少问题

[测量脚本](../scripts/bench-native.py)在七份文档上使用 61 道[固定题](../evals/library/README.md)。每题每个工具按默认设置调用一次，返回的正文包含正确来源的完整目标引文才算命中。脚本逐字节核对每条 `retrieve` 引文。平均大小按一份紧凑 JSON 计算，随文件路径长度变化。

| 问法 | 旧 `retrieve` 返回中命中 | `library_search` 返回中命中 | `retrieve` 首条命中 | `retrieve` 返回中命中 | `retrieve` 平均字节 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 中文 | 4/30 | 27/30 | 24/30 | 30/30 | 3,068 |
| 混排 | 9/13 | 9/13 | 8/13 | 13/13 | 3,223 |
| 英文 | 17/18 | 15/18 | 11/18 | 17/18 | 2,487 |

对照程序来自 `ef299fe`。开发时，结巴精确分词找回了 28/30 道中文题的完整引文，单用相邻字对找回 27/30。最终方案结合了字对、问句切分和引文窗口，无需分词模型。按 `library_search` 整段与目标范围重合计，首位、前三、前八分别命中中文 27/28/30 题、混排 8/11/11 题、英文 11/13/17 题。两版 Rust 都漏掉了英文提问、中文证据的 `q32`。

[24 组合成会话题](../evals/dialogue/zh.jsonl)为每条答案配了一条相似的干扰消息。24 个目标会话全部首位命中，没有返回明确排除的干扰项。脚本也核对会话原文偏移。以上样本用于开发，不能据此推断其他资料库的召回率。

[pi 离线集成测试](../scripts/check-native-pi.mjs)使用 pi 1.12.0 的真实 QuickJS 工作进程和脚本化模型。英文和混排问题各发起一次嵌套 MCP 请求，拿到文档及带纠正的对话。测试未覆盖模型自主选工具。

```sh
PI_PKG_DIR=/path/to/pi-coding-agent node scripts/check-native-pi.mjs
```

## 测量结果

在一台 Apple Silicon Mac 上使用发布构建、常驻 stdio MCP 和本机服务。每种语言在独立临时目录里生成 250 份日志，共 10 万条短消息。先搜编号，再对 20 个不同的主题各查一次，然后在同一连接上重查。检索耗时以 `retrieve` 的毫秒数计，不含 pi 和模型生成。

| 语料 | 首次同步 | 无变化同步 | 首轮 p50 / p95 | 重查 p50 / p95 | 编号首位命中 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 中文 | 1,643 | 29 | 5.00 / 6.00 | 1.80 / 2.13 | 40/40 |
| 英文 | 717 | 27 | 4.42 / 5.38 | 1.78 / 1.99 | 40/40 |

向 2.4 万条的日志追加一条，10 次中位耗时为 39 毫秒。大型资料库、长段落和高频词可能明显增加耗时。如需对照已归档的 Node 版，请装好旧版依赖并加 `--legacy`。

```sh
cargo build --release --locked
python3 -I -B scripts/bench-native.py --library-only
python3 -I -B scripts/bench-native.py --chinese-logs
```
