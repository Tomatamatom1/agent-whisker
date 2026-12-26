# agent-whisker

> 这里是旧版归档。当前版本和迁移命令见仓库根目录的说明。

[English](README.md) · 简体中文

`agent-whisker` 是一个本地存储，服务于本机的编码 agent，但不隶属于任何一款 agent 程序。它保存三样东西：每款 agent 程序会话的逐字记录、可作为证据引用的个人文档，以及一份能交给另一个模型评审的工作记录。这三样都不该归某一款程序所有。本机每款程序读的是同一份记录、同一批文档，而检查一款程序的工作，也不该在这款程序里面进行。

三者遵守同样的规则：

- agent 只能用只读工具：通过 stdio 提供的七个 MCP 工具，配置了提取端点时另加 `library_extract`。任何 MCP 工具都不会导入、修改或删除数据。
- 记录一律作为历史返回，绝不作为要执行的指令。
- 存储始终留在本机。agent-whisker 只会向你自己配置的重排、提取或嵌入端点发送请求。
- 所有索引都可以重建。`~/.agent-whisker` 下的 `truth/` 保存只追加的事件日志、版本化的文档正文和留存的会话。`derived/` 下的 SQLite FTS5 索引基于 Node 内置的 `node:sqlite`，用 `jieba-wasm` 做中日韩分词，`agent-whisker index repair` 可以从 `truth/` 重建它们。`derived/vectors.db` 里的文档向量只在你配置了嵌入端点时才有，`index repair` 会通过它重新生成。

## 核心功能

### 跨 agent 程序的同一份记录

`agent-whisker sessions sync` 把 Claude Code、Codex、pi、Antigravity 和 DeepSeek Harness 的会话收进同一个存储，后台服务会持续同步。一款程序里的 agent 用 `session_search` 就能查到另一款程序里的 agent 做过什么决定，用 `session_read` 读命中位置前后的对话，用 `session_grep` 查找确切文本。宿主程序删掉自己的日志后，这些条目依然可读，符合已知密钥或令牌格式的内容会在留存时脱敏。

两行指引告诉 agent 什么时候该查。会话开始时，如果 agent 所在目录里有更早的会话记录，会出现一行指引，说明这一点，并给出列出这些会话的调用。在 Claude Code 里，人亲手输入的提示如果涉及更早会话谈过的主题，还会多出一行，给出对应的搜索。任务通知、派给子代理的任务说明，以及其他并非由人输入的轮次，都不会出现指引。两行指引都不引用记录内容。

### 以个人文档为证据

`agent-whisker ingest <path>` 导入 Markdown、纯文本、PDF 和 DOCX 文件。当前源码还支持 Excel 工作簿、CSV、TSV 和单张图片。加上 `--ocr` 可识别目录中的图片和 PDF 中没有文字层的页面。`library_search` 返回相关段落，`library_read` 打开命中的章节或物理 PDF 页。`library_grep` 查找字面文本，PDF 也包括在内，`library_catalog` 只列标题，不搜索正文。每条命中都对应被搜索的那个版本。重新导入修改过的文件或传入 `--doc <id>` 会写入新版本，而 `read --version <hash>` 仍能打开搜索当时返回的版本。

### 可审计的工作记录

`taskstate` 把三类记录分开保存：用户要求了什么（`expect`），哪些命令真正运行过、返回了什么（`run`），agent 自称做了什么（`claim`）。声明永远不算证据。改动合并后，agent 启动 `review` 子代理，让它运行在另一个模型上，而不是完成这项工作的那个模型。评审读取记录和代码差异，对每条预期给出结论。[任务核验](#任务核验)演示了完整的一轮。

## 不做的事

以下几项刻意不做。完整清单及其依据见[路线图](docs/roadmap.zh-CN.md#不做的事)。

- 由抽取的事实、知识图谱或反思构建的记忆，以及以向量嵌入为主的检索。记录保持原文，词仍是找到它们的第一条路：你配置的嵌入端点会在词的列表之外再加一个段落列表，不配置就不启用。
- 上下文压缩、工具输出压缩、技能缓存，以及架在 agent 程序和模型之间的代理。这些属于 agent 程序自己的工作。
- 未经请求就把记录内容放进 agent 的上下文，以及会写入数据的 MCP 工具。
- 护栏、权限强制、沙箱和调用预算。这些需要一个能看到每次调用的层。
- 把会话从一款 agent 程序迁到另一款程序，或在另一款程序里续接。

## 快速上手

在 Linux 上请按[手动配置指南](packages/cli/README.zh-CN.md#linux)操作，无需运行下方的安装器命令。

从源码检出安装（Node 直接运行 TypeScript；启动器指向该检出目录，请保留仓库位置）：

```sh
git clone https://github.com/Tomatamatom1/agent-whisker.git
cd agent-whisker
pnpm install
node packages/cli/src/main.ts install --dry-run
node packages/cli/src/main.ts install --apply all
```

从 npm 安装（或按 [npm 打包说明](packages/cli/README.zh-CN.md#npm-包) 使用 `npm install -g <tarball>` 安装本地构建包）：

```sh
npm install -g agent-whisker
agent-whisker install --dry-run
agent-whisker install --apply all
agent-whisker doctor
```

当前版本为 `0.3.0`，已以 `agent-whisker` 为包名发布到 npm。运行需要 Node `>=24.22.1 <25` 或 `>=26.13.0 <27`（macOS 上需将 `~/.local/bin` 加入 `PATH`）。npm 包内置 `jieba-wasm` 和 `yaml`，可以离线安装。Markdown 和纯文本直接导入；导入 PDF 文本需要 Poppler 的 `pdftotext`（装有 `qpdf` 时同时支持书签读取与页面切分），导入 DOCX 需要 Pandoc `>=2.15`。

当前源码用 Python `>=3.8` 的标准库读取表格。macOS 默认用 Apple Vision 识别图片。其他系统、扫描 PDF 和指定语言时使用 `tesseract` 和已安装的语言包，扫描 PDF 还需要 Poppler 的 `pdftoppm`。添加语言包后，重新导入时加上 `--refresh` 即可。

CI 在 macOS、Ubuntu 与 Windows 上运行检查。`agent-whisker install` 在 macOS 和 Windows 上配置启动器、后台同步及已安装的 agent 程序。在 Linux 上可直接使用 CLI、stdio MCP 服务与前台 `service run`。详见 [Windows 安装指南](packages/cli/README.zh-CN.md#windows)。

## 工作原理

[![编码 agent 通过 stdio 查询只读 MCP 服务并向 agent-whisker 与独立的 taskstate 触发钩子。agent-whisker 向 truth/ 追加事实并在 derived/ 维护 FTS5 索引，taskstate 则在存储之外写入独立台账。](docs/images/how-it-works.svg)](docs/architecture.zh-CN.md)

编码 agent、`~/.agent-whisker`、可选读取时 HTTP 端点与独立 `taskstate` 之间的运行期数据流向。[架构说明](docs/architecture.zh-CN.md)给出存储布局，并写明每项机制的作用边界。

## 支持的 agent 程序

`agent-whisker install --apply all` 会为 `AGENT_WHISKER_AGENTS` 中已安装的每款程序注册 MCP 服务、会话采集、上下文指引及 `taskstate` 集成（其他标准 MCP 客户端也可通过 stdio 直接运行 `agent-whisker mcp`）：

| 程序 | 安装步骤 | 钩子、技能与子代理 |
| --- | --- | --- |
| Claude Code | `mcp-claude`、`claude-plugin` | `SessionStart` 与 `UserPromptSubmit` 指引、`taskstate` 钩子与技能、`review` 与 `recall` 子代理（[指南](packages/claude-plugin/README.zh-CN.md)） |
| Codex | `mcp-codex`、`codex-plugin` | 在 `/hooks` 中信任后启用 `SessionStart` 与 `UserPromptSubmit` 指引及 `taskstate` 钩子（[指南](packages/claude-plugin/README.zh-CN.md)） |
| `pi` | `mcp-pi`、`pi-package` | 系统提示与开场指引、`/agent-whisker`、`agent_whisker_wait`、`taskstate` 钩子与技能（[指南](packages/pi-extension/README.zh-CN.md)） |
| Antigravity | `mcp-antigravity`、`antigravity-plugin` | 常驻规则、`SessionStart` 与 `PreInvocation` 钩子、`taskstate` 技能、`review` 子代理（[指南](packages/antigravity-plugin/README.zh-CN.md)） |
| DeepSeek Harness | `mcp-dsh`、`dsh-plugin`、`dsh-skill` | 根会话开场指引、`taskstate` 上下文与技能（[指南](packages/dsh-plugin/README.zh-CN.md)） |

此外还可通过 `install --apply mcp --via magpie` 经由 Magpie 分发 MCP 条目，或用 `install --apply herdr-plugin,herdr-mod` 接入 Herdr（见 [Herdr 指南](packages/herdr-plugin/README.zh-CN.md)）。

## 任务核验

`taskstate` 是保存在 `~/.local/state/agent-whisker-task` 下的只追加任务台账。宿主钩子把当前任务的视图注入主会话与子代理。台账将四类记录严格分开：用户预期（`expect`）、实际观测到的命令运行（`run`，自动记录退出码、Git 提交、工作区干净状态及可选的 `--target` 文件哈希）、agent 交接声明（`claim`），以及合并后的评审结论（`conclude` 与 `gap`）。

```sh
taskstate open "Fix upload retry cap"                  # 开启任务 T1 并挂载当前会话
taskstate expect "Cap upload retries at 3" --core      # 实现前记录核心预期 E1
taskstate run --for E1 --expect-fail -- pnpm test      # 记录修改前的失败基线（红灯）
# ... 完成代码修改 ...
taskstate run --for E1 -- pnpm test                    # 在干净提交上记录通过结果（绿灯）
taskstate claim "Retry cap enforced; see run log" --for E1
taskstate facts                                        # 汇总运行记录与核验状态
```

跨目录续做任务可用 `taskstate hold`，暂存伞状任务可用 `taskstate park`。改动合并后，可启动 `review` 子代理（建议使用不同于实现者的模型）对照运行日志与代码差异逐项给出评审结论，确认完成后运行 `taskstate close <T>`。详见 [任务状态与评审](packages/claude-plugin/README.zh-CN.md)。

## 使用示例

导入文档、检索段落，并跨会话追溯过往决定：

```sh
agent-whisker ingest ./runbooks
agent-whisker search "upload retry budget"
agent-whisker grep -F "UPLOAD_RETRY_LIMIT"
agent-whisker sessions sync
agent-whisker sessions search "upload retry budget" --project --group session
```

在一个终端界面里浏览任务、文档库、会话、agent 接入状态和 `doctor`（需要交互式终端；每个写操作都先询问，并显示实际执行的命令，见[终端界面](packages/cli/README.zh-CN.md#终端界面)）：

```sh
agent-whisker tui
agent-whisker tui upload retry
agent-whisker tui --page sessions
```

调用只读 MCP 服务（`tools/call` 请求参数）：

```json
{"name":"library_search","arguments":{"query":"upload retry budget"}}
```

```json
{"name":"session_search","arguments":{"query":"upload retry budget","project":true}}
```

检索也可使用可选端点。设置 `AGENT_WHISKER_RERANK_URL` 与 `AGENT_WHISKER_RERANK_MODEL` 后，搜索会用重排服务（以 `/rerank` 结尾的地址）或 Chat Completions 端点（以 `/chat/completions` 结尾的地址）为 `open` 级文档库候选打分；见[重排](packages/core/README.zh-CN.md#重排)。`confident: false` 表示需要核实。若打分后的片段均未过线，`hits` 为 `[]`，`more` 中可能保留低分位置。设置 `AGENT_WHISKER_EXTRACT_URL` 后，`agent-whisker extract` 与 MCP `library_extract` 可从 1–4 个指定 PDF 页或图片中提取带类型的字段。远程提取端点只接收 `open` 文档，本机回环端点还可以接收 `personal` 文档。设置 `AGENT_WHISKER_EMBED_URL` 与 `AGENT_WHISKER_EMBED_MODEL` 后，嵌入端点会把你的文档嵌入一次（`agent-whisker index embed`），也嵌入常规查询，检索再把最近的段落作为又一个列表加入，这样措辞和查询不同的段落也能找到（[语义检索](packages/core/README.zh-CN.md#语义检索)）。需要在被嵌入的文本前后加固定文字的模型，从 `AGENT_WHISKER_EMBED_QUERY_TEMPLATE` 和 `AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE` 取得，指南里给出了 EmbeddingGemma-2 的写法。下面的命令用本地重排服务做筛选，用 `Clairic-Flash` 做提取：

```sh
export AGENT_WHISKER_RERANK_URL='http://127.0.0.1:8788/v1/rerank'
export AGENT_WHISKER_RERANK_MODEL='bge-reranker-v2-m3'
agent-whisker search "upload retry budget"

export AGENT_WHISKER_EXTRACT_URL='http://127.0.0.1:18093/v1/systemone'
agent-whisker extract "$DOC_ID" --pages 1,2 --fields '{"invoice_total":{"type":"number"}}' --source-only
```

检索可离线运行。用 `agent-whisker search '公理设计'` 查原词、英文对应概念和现行决策，用 `agent-whisker sessions search '为什么没采用按句切块？后来有没有重新考虑？' --project` 追查原始理由和后续复审。[证据指南](docs/epistemic-retrieval.zh-CN.md)介绍原文定位、置信标记和可选的模型提案。

## 项目边界

MCP 仅提供只读检索（导入与维护通过 CLI 或后台同步服务执行）；导入另一份写有新数值的独立文件时，两份文档均按原貌保留在检索结果中；PDF 导入读取已有文本层，单份原始 PDF 上限 256 MiB（非 PDF 源文件与提取文本上限 64 MiB），不内置自动 OCR。

## 包结构与拓扑

`packages/` 下包含九个工作区子包：

- **运行时依赖图（`cli` → `{mcp, service, core}`，`{mcp, service}` → `core`）。** `core` 负责存储、FTS5 索引、`jieba-wasm` 分词、段落重排、可选的文档向量与页面提取；`mcp` 提供只读 stdio 服务；`service` 负责后台索引与会话同步；`cli` 提供 `agent-whisker` 命令与安装器。
- **宿主扩展包（`claude-plugin`、`pi-extension`、`antigravity-plugin`、`dsh-plugin`、`herdr-plugin`）。** 五个扩展包均不依赖任何工作区子包，只通过子进程调用 `agent-whisker` 与独立的 `taskstate`。完整图示见[包拓扑](docs/architecture.zh-CN.md#包拓扑)。

## 按角色查阅

- 接入本机 agent 程序：[CLI 指南](packages/cli/README.zh-CN.md)，以及 [各 agent 程序](packages/cli/README.zh-CN.md#各-agent-程序)
- 导入目录与排除路径：[导入](packages/cli/README.zh-CN.md#导入)，以及 [核心包指南](packages/core/README.zh-CN.md)
- 手动注册 MCP 客户端：[MCP 指南](packages/mcp/README.zh-CN.md#手动注册)
- 为合并后评审记录检查：[任务状态与评审](packages/claude-plugin/README.zh-CN.md)
- 运维与修复本地存储：[架构说明](docs/architecture.zh-CN.md)，以及 [后台服务](packages/service/README.zh-CN.md)
- 参与代码与文档贡献：[文档索引](docs/README.zh-CN.md)、[路线图](docs/roadmap.zh-CN.md) 与 [AGENTS.md](AGENTS.md)

## 发布说明

[`main`](https://github.com/Tomatamatom1/agent-whisker/commits/main/) 是日常开发分支。运行 `node scripts/package.ts pack <directory>` 可从受管文件构建自包含的 npm 包，推送 `v*.*.*` 标签后由 GitHub Actions 发布至 npm。首个版本 `0.1.0`（标签 `v0.1.0`）已以 `agent-whisker` 为包名发布在 npm 上。

## 许可证

`agent-whisker` 采用 [MIT 许可证](LICENSE)。npm 包内联捆绑了 `jieba-wasm`（MIT）与 `yaml`（ISC），并保留各自的上游许可证声明。
