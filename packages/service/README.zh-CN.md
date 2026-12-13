# @agent-whisker/service

[English](README.md) · 简体中文

可选的后台服务让文档索引和会话索引保持最新，配置了语义阶段时还让文档向量保持最新。它只运行一个实例，按计划运行，收到提醒时也运行。会话同步出错时会单独写进日志和状态，不会改变一次成功的文档索引追平所报告的结果。

用 `agent-whisker service run` 在前台运行，用 `agent-whisker service status` 查看它的状态。受管理的安装和启动使用 macOS LaunchAgent；没有接入其他服务管理器。在 Windows 上不向系统注册任何东西：服务没有运行时，`nudge` 和 MCP 服务的启动会把它启动起来，`service install` 立即启动它，`service uninstall` 在数据目录里写 `run/stop` 让它停下，服务在下一个节拍、手头这一轮做完之后取走这个文件。在 macOS 上，`service install` 和安装步骤 `service` 写入 `~/Library/LaunchAgents/dev.agent-whisker.service.plist` 时，只覆盖它们自己那种写法的 plist（启动脚本和日志路径不限）。那里是别的东西时（你改过或自己写的 plist、链接、目录），它们拒绝执行，launchd 从那个文件运行的服务也保持原样。`service uninstall` 同样既不停止也不删除这样的 plist，并说明如何手动做这两件事。正在运行的服务若在启动脚本最近一次写入之前启动，或运行的版本与命令本身不同（原地更新不会改动启动脚本），安装步骤 `service` 会重启它，`doctor` 的 `service` 行会提示重启。

| `<data-directory>/run/` 下的文件 | 用途 |
| --- | --- |
| `service.lock` | 运行中的服务持有的 SQLite 锁。 |
| `nudge` | 它的修改时间表示有活要做。更新它不会打开存储。 |
| `stop` | 仅 Windows：停止请求，由 `service uninstall` 和重启写入；服务在下一个 tick 取走它。 |
| `service.json` | 进程状态、它运行的代码的版本，以及最近一轮做了什么。 |
| `service.log` | 后台服务的标准输出和标准错误：macOS 上由 launchd 为 LaunchAgent 打开；Windows 上由分离启动（`service ensure`、`service install`）为它启动的服务打开。服务自己从不打开它。 |

`service.json` 是一个 JSON 对象，每一轮之后重写；读取的一方忽略它不认识的字段，没有后来加的字段的文件照旧读取。`pid`、`startedMs` 和 `version` 描述进程。`lastRunMs` 是最近一轮开始的时间，`lastRoundMs` 是这一轮用了多少毫秒。`lastResult` 是最近一次文档索引追平的结果，`lastError` 是最近一轮失败的错误码、消息和时间（`atMs`），下一轮成功时清空；同样的失败（错误码和消息都相同）连续出现时，从第二轮起它还带着 `sinceMs`，即这一连串失败第一轮的时间，也就是 `service.log` 为这一连串失败写的那一行的时间。`lastSessions` 的 `error` 也以同样方式为会话这一半带上 `sinceMs`。`lastSessions` 是会话这一半最近一次做了什么：`syncSessions` 给出的计数（`files`、`parsed`、`unchanged`、`removed`，没有目录的来源在 `missing` 里，智能体列表排除的在 `off` 里），或者它失败时的 `error`（错误码和消息），两种都带着它结束的时间（`atMs`）。文档这一半失败的一轮走不到会话这一半，保留之前的 `lastSessions`；会话失败从不设置 `lastError`。一轮写不了 `service.json` 时（`run/` 不可写、磁盘已满），它的状态留在内存里，服务照常运行；之后第一个能写的轮次把它记下来。`agent-whisker service status` 把这些字段打印成一行，`--json` 原样给出这个文件。只要 `lastError` 或 `lastSessions` 的 `error` 有值，`doctor` 的 `service` 一行就给出警告。

`service.log` 在这些时候写一行：服务启动或停止时，智能体列表有误时（启动时写一次），崩溃时（连同调用栈），下面说的每个压缩结果，以及失败发生变化时。失败的一轮写 `service round failed: <code>: <message>`，会话这一半失败写 `service sessions sync failed: <code>: <message>`；同一半在之后的轮次里再遇到同样的错误码和消息，只计数，不再写。失败之后的第一次成功写一行，`service round succeeded after <n> failed rounds since <time>` 或 `service sessions sync succeeded after <n> failed rounds since <time>`，其中 `<time>` 是这些失败里第一次的时间。计数只记在内存里，所以重启之后第一次失败会再写一次。日志写不进去的一行就丢掉，服务照常运行。成功之后又成功的一轮什么也不写。

每一轮结束时，后台服务可能用 `VACUUM` 压缩 `derived/` 下的文档索引和会话索引。条件是：空闲页至少有 16 MiB，并且占文件的三分之一；对会话索引 `derived/sessions.db`，文件里的有效数据不超过 128 MiB（文档索引 `derived/index.db` 没有有效数据上限，它的写锁持续到有效数据复制完为止）；没有别的连接正在写它；磁盘空间足够。服务运行期间，每个数据库每 7 天最多压缩一次。上一次尝试只记在内存里，所以每次启动服务都会多允许一次：会话很长且不断增长时，会话索引大约一百轮之内空闲页就会重新超过三分之一，因此它每 7 天或每次启动服务时重写一次，以更频繁的那个为准。每次压缩、跳过（文件太大、磁盘空间不足）或失败，都会在 `service.log` 里写一行。

公开 API 提供 `runService`、`serviceStatus`、`serviceRunning`、`nudgeService`、`installService`、`uninstallService`、`restartService`、`ensureService`、`launchAgentState`，`startService` 和 `stopService`（Windows 上的按需启动和停止文件），`stateFields`（`service.json` 的字段），`ServiceError` 及其 `ServiceErrorCode`，以及 `foreignPlist`：安装程序和 `doctor` 对一个不是安装程序写的 plist 给出的那句话。命令解析和信号处理由 CLI 的代码负责。它在工作区里唯一的依赖是 core。平台相关的行为见[架构](../../docs/architecture.zh-CN.md)。

## 证据提取

本地提取随文档和会话索引一起运行。要收集模型提案，请配置[证据端点](../../docs/epistemic-retrieval.zh-CN.md)，在服务环境中设置 `AGENT_WHISKER_EVIDENCE_BACKGROUND=1`。每轮最多检查两段。`service status` 报告最近一批的结果。会话和敏感文本留在本地。远程端点只接收公开段落。

## 向量部分

配置了语义阶段时（服务的环境里有 `AGENT_WHISKER_EMBED_URL` 和 `AGENT_WHISKER_EMBED_MODEL`，与 `agent-whisker index embed` 一样；这个阶段本身见 [core](../core/README.zh-CN.md#语义检索)），每一轮的最后是向量部分：`syncVectors` 为索引里有而 `derived/vectors.db` 里还没有的文档生成向量，所以配置过一次端点的用户不必再运行那条命令。这一部分每走一步（规划，以及保存回来的结果）才打开一次存储，并在向端点发请求之前关掉它，所以端点工作期间不持有任何锁。30 秒之后它不再开始新的规划，正在进行的一批会做完。它带着剩下的工作停下时，下一轮在下一个 tick 就开始，而不是等提醒或空闲间隔，一个大的文档库就这样在后台分段处理：8,944 篇文档（369,956 个分块）的第一次向量化在 GPU 被共用的情况下用了 40 分钟，大约每秒 75 到 145 个分块。向量部分只在它结束之前拖住下一轮；端点一直不答复的请求，则拖到这个请求自己的期限。语义阶段没有配置或被拒绝时（两个变量只设了一个、地址不是 `http` 或 `https`、要求把个人文本发往不是回环的地址），这一部分什么也不做：不发请求，没有 `vectors.db`，`service.json` 里也没有对应字段。

端点不可用不会让服务或它的索引工作停下。这一部分以 `failed` 结束并带上端点给出的原因，文档仍然待处理。向量部分无论因为什么以 `failed` 结束，服务在十分钟内都不再开始向量部分，文档和会话的轮次照自己的节奏继续，所以一个卡住不答的端点每十分钟只耗掉一个请求期限，而不是每轮一个。`service.log` 只写这次失败一次，格式是 `service vector sync failed: <reason>`，原因不变时不再重复写；失败之后的第一次成功写 `service vector sync succeeded after <n> failed rounds since <time>`。端点永久拒绝的文档会被记为失败，只肯接受截短文本的文档用它的前一部分嵌入，与 `index embed` 相同；服务从不重试这两种文档，重试由 `agent-whisker index embed --retry` 来做。停止服务（`SIGTERM` 或 `SIGINT`）会立即中止正在进行的这一部分，已经生成的向量保留。

服务的设置来自它的环境，即启动脚本给的环境，命令行可能用另一套设置。`vectors.db` 只保存一个模型、一个段落模板的向量，为另一个模型或模板做规划会删除所有行，所以只有人发出的命令才会替换它们：向量部分在嵌入之前，先问已存的向量是否符合自己的设置。它们属于另一个模型或另一个段落模板、而文件里有任何一行时，这一部分不嵌入也不删除任何东西，以 `failed` 结束，原因里写明 `agent-whisker index embed`，即用服务的设置替换它们的命令。由代码的其他版本生成的向量它照样替换：升级不是两种设置之间的分歧。

`service.json` 多了 `lastVectors`，即最近一次向量部分的报告：`atMs`，`state`（`done`，带着剩余工作停下的 `paused`，或 `failed`），`model`，`embedded`（这一次生成的 `documents` 和 `chunks`），`failed`（这一次记为失败的文档），`pending`（剩下的；遇到另一套设置的向量时，是服务的设置要嵌入的量）以及失败之后的 `reason`。向量部分还没有运行过时它不存在，所以语义阶段没有配置或被拒绝时也不存在，更早的服务写的文件里也没有；服务启动时会忘掉它。抛出错误的存储步骤（正在维护、`vectors.db` 损坏）以同样的方式记录，没有计数。`agent-whisker service status` 多一个短语 `vectors: done with <model>, embedded 24 documents (72 chunks), nothing pending, at <time>`，`--json` 把这个对象放在 `state.lastVectors` 下。
