# @agent-whisker/core

[English](README.md) · 简体中文

core 负责本地存储：存储的身份标识、日志、blob、reducer、作用域与层级检查、导入、文档与会话检索，以及派生索引的重建。它唯一的运行时依赖是 `jieba-wasm`（WebAssembly 中日韩分词），也不加载任何 agent 框架。会话适配器解析本机文件；只有配置了重排服务并且开启了重排时，文档检索才会联系它。

其他包通过 `src/index.ts` 中的公开 API 打开和查询存储。只有 core 向日志追加事件。留存的会话历史使用另一个单独的权威数据库。`nudgeStore({ home, nowMs })` 更新 `nudgePath(home)` 返回的文件，既不打开存储，也不获取数据库锁。`storeStamp(home)` 只对 `truth/journal.db`、`truth/journal.db-wal`、`truth/sessions.db`、`truth/sessions.db-wal` 和 `run/nudge` 做 `lstat`，返回一个指纹字符串，不打开存储，也不加锁；界面比较前后两个指纹，判断是否需要重新加载。`Host` 有一个可选的惰性字段 `tty`，只有 `tui` 用到它；MCP 服务的 stdio 不受影响。`store.ingestFile` 按[身份规则](../../docs/architecture.zh-CN.md#存储与检索)确定文件对应的文档，返回 `{ docId, version, status, removed, label }`：`status` 是 `added`、`moved`、`updated` 或 `unchanged`；`removed` 表示该文档已被移除（导入从不恢复它）；`label` 是目录和检索结果里显示为 `source` 的内容。

日志有三个流：`library`、`registry` 和 `trace`；前两个有 reducer，`store.state` 读取项目和文档。追加事件时，其他任何流的事件都会被拒绝。一个数据目录要成为存储，需要有文件 `store.lock` 和目录 `maintenance/`，它们不加锁就会被检查（它们就是锁本身和维护请求的队列）；还要有 `truth/`，它只在持有 `store.lock` 的共享锁时才被检查和打开。`probeStore({ home })` 只用 lstat 检查数据目录和前两者，供不能等待锁的调用方使用。`initCreatesStore(home)` 只读地判断 `initStore` 能否在那里创建存储（路径不存在，或是一个空目录）；CLI、MCP 和服务只在它为真时建议 `agent-whisker init`，其他情况原样转述 `NotAStore` 的消息。`openStore` 重建较旧的派生文件，遇到较新的派生文件则以 `StoreTooNew` 拒绝；规则见[存储兼容性](#存储兼容性)。损坏的数据库是 `Corrupt`。存储中的文件或目录无法打开、读取或写入时（权限、磁盘已满、I/O 错误），无论在打开时、在事务中还是作为 `truth/blobs` 下的 blob，都是 `StorageFailed`，details 为 `{ file, sqlite }`，即 SQLite 的扩展错误码或 errno 码；它的消息保留系统给出的原文，不提任何命令，也不会因此重建、删除或重试任何东西。存储布局见[架构](../../docs/architecture.zh-CN.md)。

## 存储兼容性

- **权威文件**（`store.lock`、`truth/journal.db`、`truth/sessions.db`）：打开时检查 `PRAGMA application_id` 与 `PRAGMA user_version`。高于当前版本时以 `StoreTooNew` 拒绝；`truth/sessions.db` 的就地升级在写事务内完成，不兼容的旧日志格式直接拒绝，不改动磁盘。
- **派生文件**（`derived/state.db`、`derived/index.db`、`derived/sessions.db`）：按版本号、日志身份标识、`REDUCER_VERSIONS` 与 `TOKENIZER_REV` 校验。较旧或不匹配的派生文件会自动从 `truth/` 重建；较新的版本以 `StoreTooNew` 拒绝（或通过 `index repair` 重建）。
- **只追加历史**：重新分类或更新元数据时追加新的 `doc.put` 事件，不改写既有日志行；`truth/blobs/` 下的不可变文件始终以 SHA-256 命名。

入库时把原始字节的 SHA-256 记在 `sourceHash` 中，用于确定版本和识别文件移动；只有提取的文本和大纲需要存成 blob。对于未变的 PDF 和 Word 文档，同一作用域和提取器会复用经过校验的 blob，不再运行转换器。`pruneBlobs({ home })` 在独占维护锁下删除未引用的 blob，包括旧版软件留下的冗余原件；日志中每个版本的文本和大纲都会保留，包括已移除的文档。

## 评判网关

网关地址（路径不以 `rerank` 结尾）只收到前 20 个 `open` 层级候选。检索发一个批量 `POST` 请求，带 `content-type: application/json`，设置密钥时还带 `authorization: Bearer <key>`。问题取显式给定的问题，未给则取第一个查询。`state.passages` 的每一项对应一个 `noul` 问题；两个候选的请求如下：

```json
{"model":"<model>","state":{"query":"<question>","passages":{"p0":{"document":"<title>","section":"<section>","passage":"<text>"},"p1":{"document":"<title>","section":"<section>","passage":"<text>"}}},"questions":{"p0":{"type":"noul","instructions":"Passage p0 in state.passages contains the information needed to answer state.query"},"p1":{"type":"noul","instructions":"Passage p1 in state.passages contains the information needed to answer state.query"}}}
```

得分分别来自 `answers.p0.noul` 等字段。在段落模式中，若有至少两个得分达到 `AGENT_WHISKER_RERANK_THRESHOLD`（默认 0.5），网关再发一个 `choice` 问题 `questions.best`，比较最多八个入围段落，并允许选 `none`。选中 `none` 且概率至少为 0.8 时，下调疑似误匹配段落的得分；否则用选择及其概率排列入围段落。文档模式跳过第二阶段。

使用本地 llama-server 时，可将 `#choice` 加在 `AGENT_WHISKER_RERANK_URL` 地址后，例如 `http://127.0.0.1:8788/v1/systemone#choice`。片段不会发往服务器。这样会直接跳过批量请求；多问题批次返回 HTTP 400、413 或 500 时也会切换到相同流程：每个单选问题比较最多十个候选，必要时再进行一次决选。`doctor` 的单段探测仍发送 `questions.a`，类型为 `noul`。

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
2. 在其他读取器旁边写它的读取器。逐行的解析器遇到不认识的行类型返回 `unknown`，遇到认识的类型但缺少字段时返回 `bad`；程序记录了子代理的父会话时，用一个链接函数读出它。
3. 按程序自己的目录布局添加虚构的测试数据，放在 `tests/fixtures/sessions/<id>/` 下，或者由构造函数在测试时写出，绝不放二进制文件。把 id 加进 `tests/core/session-outputs.test.ts` 的 `AGENTS`、把它的变量加进 `agentEnv`，再加进 `tests/core/sessions.test.ts` 和 `tests/core/compact.test.ts` 里的 `SessionRoots` 字面量。
4. 运行 `tests/core/session-outputs.test.ts`。只有新程序的值可以变（它的状态行、它的根目录、`harness must be one of …` 这条消息、它的测试数据带来的内容）：把它们复制到 `tests/fixtures/session-outputs.json`。其他任何差异都是回归。
5. 更新冻结的 `tests/mcp/tool-definitions.json` 和 `tests/mcp/server.test.ts` 里它的字节预算（`harness` 的枚举变长了）、`packages/mcp/src/instructions.ts` 里关于大小的注释、列出各程序的测试（`tests/cli/doctor.test.ts`、`tests/mcp/sessions.test.ts`），以及提到它们的文字：`session_search` 的描述、服务说明的第一行和各指南。

一行的解析器对文件的处理结果有任何变化时，把它的 `rev` 加一；下一次同步会重新收集按旧版本留存的文件。
