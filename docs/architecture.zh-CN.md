# 架构

Rust 版请看[新版设计与检查](native.zh-CN.md)。以下内容适用于 Node 版。

[文档索引](README.zh-CN.md) · [English](architecture.md) · 简体中文

本页描述当前的工作区。行为的细节见下面链接的各包指南。

## 包边界

工作区里的每个包都以 `@agent-whisker/<directory>` 命名。

| 包 | 负责 |
| --- | --- |
| [`core`](../packages/core/README.zh-CN.md) | 存储的身份标识、日志、blob、reducer、作用域、导入、文档目录、文档与会话检索、派生索引重建，以及可选的文档向量、段落重排与页面字段提取。 |
| [`cli`](../packages/cli/README.zh-CN.md) | `agent-whisker` 可执行文件、密钥库的选择、诊断、安装，以及 `src/tui/` 里的终端界面：它通过 CLI 自己的命令（带 `--json`）和 `taskstate` 读取数据，空闲时不持有任何锁。 |
| [`mcp`](../packages/mcp/README.zh-CN.md) | 标准输入输出协议、客户端根目录，以及七个只读检索工具（配置提取端点后额外开放 `library_extract`）。 |
| [`service`](../packages/service/README.zh-CN.md) | 后台索引、进程协调和 LaunchAgent 管理。 |
| [`pi-extension`](../packages/pi-extension/README.zh-CN.md) | pi 包：会话开始时把 agent-whisker 里有什么、什么时候调用它和开场提示放进系统提示的一个段落；任务视图；在 `taskstate` 调用里记下写入者；任务状态技能；工具 `agent_whisker_wait`；`/agent-whisker` 命令；提醒后台服务。每件事都通过启动 CLI 或 `taskstate` 完成，只导入 Node 自带的模块，所以从 Git 或 npm 安装它时不需要解析任何依赖。 |
| [`herdr-plugin`](../packages/herdr-plugin/README.zh-CN.md) | TUI 插件清单和单独的 Herdr 应用 mod。两者都调用 CLI。 |
| [`claude-plugin`](../packages/claude-plugin/README.zh-CN.md) | Claude Code 插件 `agent-whisker`：`taskstate` 命令、它的四个任务状态钩子、三个运行 `agent-whisker nudge` 的钩子和三个运行 `agent-whisker hook claude` 的钩子、任务状态技能、评审代理和回忆代理（[任务状态](../packages/claude-plugin/README.zh-CN.md#状态)、[指引行](../packages/claude-plugin/README.zh-CN.md#组成部分)）。它是一个无依赖的 JavaScript 文件，不打开存储；需要存储的钩子调用 CLI。同一个目录也是 Codex 插件：Codex 读取它自己的清单（`.codex-plugin/plugin.json`），清单指向 Codex 的钩子（`hooks/codex.json`），即 `agent-whisker hook codex`、`taskstate hook …` 和 `agent-whisker nudge`。 |
| [`antigravity-plugin`](../packages/antigravity-plugin/README.zh-CN.md) | Antigravity 插件 `agent-whisker`，由 agy 用 `agy plugin install` 安装：一条始终生效的规则（规则块里的四行），运行 `agent-whisker hook antigravity`、`taskstate hook … antigravity` 和 `agent-whisker nudge` 的钩子，以及 Claude Code 插件的任务状态技能和评审代理的副本。只有文件，没有代码；它的钩子调用 CLI 和 `taskstate`。 |
| [`dsh-plugin`](../packages/dsh-plugin/README.zh-CN.md) | DeepSeek Harness（dsh）插件，一个 JavaScript 文件，由 dsh 从它主目录补丁层里的一行加载，在 dsh 自己的进程里运行：把开场提示（`agent-whisker hook dsh`）和任务视图（`taskstate hook … dsh`）作为根会话的运行时上下文，子代理共享它们；写明 `taskstate` 写入者的变量；拒绝设置这些变量的 shell 命令；提醒后台服务；给 `doctor` 用的加载记录。它只导入 Node 自带的模块，并启动 CLI 和 `taskstate`。 |

### 包拓扑

谁启动谁，哪个包依赖哪个包。每个编码 agent 加载对应的宿主扩展包（Codex 也通过目录内的 Codex 清单加载 `claude-plugin`）。五个宿主扩展包均不依赖任何工作区子包，只以子进程方式调用 `agent-whisker`（以及在适用处调用独立的 `taskstate`）。

![包拓扑](images/package-topology.svg)

运行时代码使用各包的公开入口；不要导入另一个包的内部实现。每个 TypeScript 包都从 `src/index.ts` 导出公开 API。CLI、MCP 服务和后台服务共用 core 提供的 `Host` 和 `systemHost()` 来访问环境。core 唯一的运行时依赖是 `jieba-wasm`。源码直接通过 Node 的类型擦除运行；请使用可擦除的语法，相对导入要写上 `.ts`。

## 存储与检索

运行时数据在仓库之外。`AGENT_WHISKER_HOME` 指定数据目录的绝对路径，默认是 `~/.agent-whisker`。只有 core 打开 `store.lock` 以及 `truth/` 和 `derived/` 下的文件。`derived/` 下的一切都可以删除，并从 `truth/` 重建；其中的向量还需要生成它们的嵌入端点。重排服务的密钥不在存储里：它在 macOS 钥匙串中，或在 `AGENT_WHISKER_KEYSTORE` 指定的目录里。

| 路径 | 类别 | 内容 | 由谁写入 |
| --- | --- | --- | --- |
| `store.lock` | 协调 | 一个 SQLite 文件，它的身份标识表明这个目录是一个存储；它的锁就是维护屏障。 | 由 `init` 创建。每次打开存储都以共享方式持有它的锁；维护操作（`index repair`、`index reclassify-kinds`、`index gc`）以独占方式持有。 |
| `maintenance/` | 协调 | 等待独占锁的维护操作的请求文件。 | core 的屏障。 |
| `truth/journal.db` | 权威 | 只追加的日志：`library`、`registry` 和 `trace` 三个流的事件，按追加的顺序以 `seq` 编号，以及设备 id。 | 由 `init` 创建。之后只由 core 的追加函数写入，服务于修改文档库或项目的 CLI 命令（`ingest`、`document`、`project`、`index reclassify-kinds`）。 |
| `truth/blobs/` | 权威 | 以 SHA-256 命名的不可变文件：每个版本提取出的文本和大纲（不保存源文件本身）。 | `ingest` 写入；`index gc` 在独占锁下删除没有任何事件引用的文件。 |
| `truth/sessions.db` | 权威 | 每个 agent 程序留存的会话，包括条目和保留下来的工具结果摘录；程序删除自己的文件后仍可读取。 | `sessions sync` 和后台服务的每一轮；`sessions forget`；从 CLI 或 MCP 服务读取一个会话时，会刷新它读取的那一个会话。使用它自己的 SQLite 事务，而不是日志事件。 |
| `derived/state.db` | 可重建 | 项目、路径、文档、版本、位置、已录证据、别名、修订关系及提取检查点的日志投影。 | core 的投影，在打开存储时和读取之前，由打开存储的那个进程进行。 |
| `derived/index.db` | 可重建 | 文档块和标题的 FTS5 索引，以及各版本的证据、别名和噪声标记。 | `agent-whisker index`、后台服务的每一轮，以及发现它落后的文档检索。 |
| `derived/sessions.db` | 可重建 | 留存条目的 FTS5 索引，以及本地证据、别名和噪声标记。 | `sessions sync` 和后台服务的每一轮；读取一个会话会更新该会话的行，`sessions forget` 删除它们。 |
| `derived/vectors.db` | 可重建，需要嵌入端点 | 语义阶段的向量：每篇文档一行，其片段以有符号字节保存，只在这一行仍与索引里的对应行一致时才算数（8,944 篇文档为 146 MB）。只在存储做过嵌入之后才有。 | `agent-whisker index embed`，以及配置了该阶段时的 `index repair`，它保留完好的文件，只补上缺的部分；`index repair --vectors` 删掉它，让每个向量都重新生成。检索只读它，从不创建它。 |
| `run/` | 进程状态 | `nudge`、`stop`、`service.lock`、`service.json` 和 `service.log`（[后台服务的文件](../packages/service/README.zh-CN.md)）。 | `nudge`：由 `agent-whisker nudge` 写入，插件的钩子和 pi 扩展会运行它。`stop`：Windows 上由 `service uninstall` 和重启写入。其余文件：后台服务；`service.log` 在 macOS 上由 launchd 打开，在 Windows 上由分离启动（`service ensure`）打开。 |
| `~/.local/state/agent-whisker-task/state.jsonl`（`$AGENT_WHISKER_TASK_HOME` 是绝对路径时为它），**在存储之外** | 权威，用于任务状态 | Claude Code 插件只追加的任务记录：目标、预期、带退出码的运行、声明、结论。运行记录和会话文件放在它旁边。 | 只有 `taskstate`。它从不打开存储，也从不触碰 `truth/`（[插件指南](../packages/claude-plugin/README.zh-CN.md#状态)）。 |

文档的 id 在创建时确定，导入从不改变它。文档的文件在哪里，记录为它的位置：项目文档对所有检出目录只有一个位置，即相对项目根目录的路径；用户文档每台设备一个位置，在家目录下记为 `~/…`，在其他地方记为绝对路径，所以每台机器记录自己的位置。为一个文件选定文档时，导入依次取：`--doc` 指定的文档；已经有这个位置的文档，或者位置只差大小写或 Unicode 规范化、并指向同一个文件的文档；源文件字节相同、而旧位置已不存在的文档，也就是被移动的文件；都没有时，新建一个文档。

文件里空闲的部分足够多时，后台服务通过 `node:sqlite` 用 `VACUUM` 压缩 `derived/index.db` 和 `derived/sessions.db`；其他文件都不压缩。条件见[后台服务指南](../packages/service/README.zh-CN.md)。

写入由 CLI 管理。MCP 不提供管理文档库或历史的工具，不过检索时可以在内部追平索引。文档检索使用 SQLite FTS5 和排名融合；配置了嵌入端点并且文档已嵌入时，再加一个按语义最接近查询的片段列表，在有 8,944 篇文档的资料库上，常驻进程里检索的中位耗时从 31 毫秒变为 99 毫秒。配置了可选的重排服务时，它会收到问题和候选摘录。每个工具的结果形状见 [MCP 指南](../packages/mcp/README.zh-CN.md#工具)。

### 独立的检索控制项

过去，调大返回条数也会加深检索，还可能向重排服务发送更多正文。下面的[设计矩阵](https://web.mit.edu/people/hlipson/papers/icad.pdf#page=4)为每项功能需求（FR）分配一个设计参数（DP）。勾号表示只调整该列时能改变的预算。实际命中仍取决于语料、筛选和排名。

| 功能需求 | `limit` | `deep` | `rerank_pool` | `max_excerpt_bytes` |
| --- | --- | --- | --- | --- |
| 返回条数，最多 50 条 | ✓ | | | |
| 每条词法或向量列表的候选数，50 或 200 | | ✓ | | |
| 开启重排时送去评分的候选数，默认 20 | | | ✓ | |
| 每条结果展示的摘录字节数 | | | | ✓ |

核心包在 `search-budget.ts` 中管理预算。CLI 和 MCP 在生成查询向量前校验输入。重排请求每批发多少由传输层决定。摘录上限只管展示，要将段落留在本机请关闭重排。

按[信息公理](https://web.mit.edu/pccs/pub/2003/tlee-complexity.pdf#page=48)，`node scripts/eval-design.ts` 以标注证据进入前八名的题目比例估计 `I = −log₂ P(success)`。61 道样题在两个深度下均命中 57 道，均为 0.0978 比特，首个证据的名次也没有变化。平局时默认选工作量较小的 50。本次只测了一项需求和一组语料。变更默认值前请用有代表性的数据复测。

遇到决策问题，core 会先按范围查主题索引，再截取候选。手工关系直接指定前一条记录。自动关联需要找到匹配的已定决策，且原文明确提及变更或复审。[证据指南](epistemic-retrieval.zh-CN.md)介绍召回后的核验流程。从会话提取的文字不进入事件日志，遗忘会话时可一并移除其证据。

## 平台边界

集成安装程序支持 macOS 和 Windows，受管理的后台服务在 macOS 上是 LaunchAgent。Windows 上不向系统注册任何东西：`service ensure`（`nudge` 和 MCP 服务的启动都会运行它）在服务没有运行时把它启动起来，`service install` 立即启动它，`service uninstall` 用一个停止文件让它停下（见 [CLI 指南](../packages/cli/README.zh-CN.md#windows)）。在其他平台上，`service run` 和 `service status` 本身不受平台限制，但没有接入 systemd 或其他服务管理器。在这些平台上，`launchAgentState` 不运行 launchd 命令，`doctor` 给出警告，`service install` 和 `uninstall` 报告 `NotAvailable`，`service ensure` 报告同样的情况，但以退出码 0 结束。在 Linux 上安装后台服务属于[路线图](roadmap.zh-CN.md#下一步)上的标准安装。

安装程序和 doctor 探测 shell 时，优先使用非空的 `AGENT_WHISKER_SHELL`；否则，`SHELL` 的文件名是 zsh、bash 或 sh 时就用它，再不然在 macOS 上退回 `/bin/zsh`，在其他平台上退回 `/bin/sh`。这个 shell 必须支持用 `-lc` 做登录探测、用 `-c` 做非登录探测。

## 共享基础函数

复用这些辅助函数，不要改变调用方接受的输入、错误或排序策略。

| 位置 | 约定 |
| --- | --- |
| `packages/core/src/db.ts` | `rollbackQuietly`、`withReadSnapshot`、`withImmediateTransaction`、`derivedDbError` 和 `statementCache`。`statementCache` 在一个工作单元（一轮投影、一次会话同步）之内按 SQL 文本缓存编译好的语句，不按连接区分，因为语句会让它的连接一直存活。只清理调用方真正打开的事务。回滚失败不会取代原来的错误；调用方保持其正常的提交与回滚策略。 |
| `packages/core/src/validation.ts` | `isPlainObject` 拒绝 null、数组和非对象，但不检查原型。`checkKnownFields` 检查自有的可枚举字符串键；它不取代追加路径上的严格检查。`checkLimit` 的默认值由调用方提供，只在适用时才给最大值（文档检索传 50；会话检索不传）。 |
| `packages/core/src/ranking.ts` | `rrfScore` 和 `RRF_K`。候选的身份、分组和平局处理由调用方负责。`search.ts` 保留评测用到的 `RRF_K` 导出。 |
| core 的公开入口 | `isErrno`、`sqliteErrcode` 和 `SQLITE_BUSY`。SQLite 错误分类检查带有数字 code 的 Error，并使用其低八位。其他包不应重复实现。`fsyncDir` 同步一个目录的条目，在 Windows 上什么也不做，因为 Windows 无法为同步打开目录。`writeFileAtomic` 在存储之外完整地写一个文件（启动器、install 写的文件、文件密钥存储、后台服务 `run/` 下的文件）：先写到旁边一个已同步的临时文件，再用 rename 放到位（在 Windows 上，有读者占着该文件时会重试），对于必须尚不存在的文件则用 link，然后同步目录；`atomicTempTarget` 把一次被中断的写入留下的临时文件与用户自己的文件区分开。`isoTime` 把以毫秒计的时间打印为 ISO 8601 UTC（`Date` 无法表示的值打印为纪元起点），`oneLine` 把一条消息放在一行；CLI、MCP server 和后台服务都用它们打印。`onDiskPath` 按 core 记录文档位置的方式解析一个路径（不存在的路径通过它最近的已存在祖先解析）；CLI 和 MCP server 通过它给出 grep 的位置。 |
| `packages/cli/src/command.ts` | `describeError` 识别 `ServiceError`，复用 `errorText`，不改变命令的退出策略。各命令输出里的计数和列表由 `counted` 和 `listOf` 写出。`errnoText` 用错误的 code 说明一个文件为什么读不了，`harnessOption` 读取每个 sessions 命令的 `--harness`。 |

不要把私有的事务辅助函数暴露给无关的调用方。

## 存储兼容性

权威数据库与派生数据库的版本门控和重建规则见[存储兼容性](../packages/core/README.zh-CN.md#存储兼容性)。重新判定文档种类时追加普通的 `doc.put` 事件，而不是改写历史。

## 工作区验证

`tests/<package>/` 存放各包的测试；`tests/fixtures/` 存放合成的测试数据。`tests/workspace.test.ts` 强制检查根目录允许的条目、包依赖和源码约定。`scripts/` 存放维护和验证工具。

检索基准见[评测套件](README.zh-CN.md#指南与设计)。评测工具遇到工具失败、格式错误的 JSON 或无效的结果形状时必须中止；只有有效的空结果才算未命中。
