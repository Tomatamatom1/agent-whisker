# agent-whisker

[English](README.md) · 简体中文

`agent-whisker` 是面向编码 agent 的本地文档库与会话存储。它在本机索引 Markdown、纯文本、PDF、DOCX 文件以及本地 agent 的历史会话记录。用户与 agent 可通过 CLI 或只读 stdio MCP 服务检索原文段落、物理 PDF 页与对话轮次，并可按需启用读取时段落重排与页面字段提取。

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

当前版本为 `0.1.0`，已以 `agent-whisker` 为包名发布到 npm。运行需要 Node `>=24.22.1 <25` 或 `>=26.13.0 <27`（macOS 上需将 `~/.local/bin` 加入 `PATH`）。Markdown 和纯文本直接导入；导入 PDF 文本需要 Poppler 的 `pdftotext`（装有 `qpdf` 时同时支持书签读取与页面切分），导入 DOCX 需要 Pandoc `>=2.15`。

CI 在 macOS、Ubuntu 与 Windows 上运行检查。`agent-whisker install` 在 macOS 和 Windows 上配置启动器、后台同步及已安装的 agent 程序；在 Linux 上可直接使用 CLI、stdio MCP 服务与前台 `service run`。详见 [Windows 安装指南](packages/cli/README.zh-CN.md#windows)。

## 适用场景

- **本地文档检索。** 用 `agent-whisker ingest <path>` 导入运维手册、论文与规范，用 `search` 排列相关段落，用 `grep -F` 查找字面匹配，并用 `read` 打开命中的章节或物理 PDF 页。
- **Agent 会话历史。** 同步并联合检索本机各编码 agent 的历史会话（`sessions sync`、`sessions search`），或用 `sessions read` 查看前后多轮对话。
- **只读 MCP 检索。** 向编码 agent 提供七个 stdio 工具（`library_search`、`library_read`、`library_catalog`、`library_grep`、`session_search`、`session_read`、`session_grep`）；配置提取端点后额外开放 `library_extract`。
- **任务记录核验。** 通过 `taskstate` 将用户预期、实际命令运行（`taskstate run --for <E> -- <command>`）与完成声明分开记录，便于合并后由另一模型核对运行结果。

## 系统特性

- **只追加事实源与可重建索引。** 在 `~/.agent-whisker` 下，`truth/` 保存只追加事件日志、版本化文档正文和留存会话；`derived/` 下的 SQLite FTS5 索引可随时通过 `agent-whisker index repair` 重建。
- **本机词法检索。** 全文检索使用 Node 内置的 `node:sqlite` 与负责中日韩分词的 `jieba-wasm`。npm 包内置 `jieba-wasm` 和 `yaml`，支持离线安装。
- **会话留存与敏感信息脱敏。** 会话条目同步后，即便宿主程序清理自身日志仍可读取；符合已知密钥或令牌格式的内容会在留存时脱敏。
- **版本化原文留存。** 重新导入修改后的文件或传入 `--doc <id>` 会写入该文档的新版本，`read --version <hash>` 可固定读取搜索命中时的版本。
- **读取时段落筛选。** 设置 `AGENT_WHISKER_RERANK_URL` 与 `AGENT_WHISKER_RERANK_MODEL`（本地 `llama-server` 分组比较可在地址末尾加 `#choice`）可在读取时为 `open` 级候选打分；判定 `confident: false` 时，`hits` 为 `[]`，弱候选仅作为定位信息保留在 `more` 中。
- **按需页面提取。** 设置 `AGENT_WHISKER_EXTRACT_URL` 后，可通过 `agent-whisker extract` 与 MCP `library_extract` 从 1–4 个指定 PDF 页或图片提取带类型字段（远程端点仅接收 `open` 文档，本机回环端点可读取 `personal` 文档）。

[架构说明](docs/architecture.zh-CN.md)写明了上述每项机制的作用边界。

## 工作原理

[![编码 agent 通过 stdio 查询只读 MCP 服务并向 agent-whisker 与独立的 taskstate 触发钩子。agent-whisker 向 truth/ 追加事实并在 derived/ 维护 FTS5 索引，taskstate 则在存储之外写入独立台账。](docs/images/how-it-works.svg)](docs/architecture.zh-CN.md)

编码 agent、`~/.agent-whisker`、可选读取时 HTTP 端点与独立 `taskstate` 之间的运行期数据流向。详见[架构说明](docs/architecture.zh-CN.md)。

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

`taskstate` 是保存在 `~/.local/state/agent-whisker-task` 下的只追加任务台账，由宿主钩子自动注入主会话与子代理上下文。它将四类记录严格分开：用户预期（`expect`）、实际观测到的命令运行（`run`，自动记录退出码、Git 提交、工作区干净状态及可选的 `--target` 文件哈希）、agent 交接声明（`claim`），以及合并后的评审结论（`conclude` 与 `gap`）。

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
agent-whisker tui --page sessions
```

调用只读 MCP 服务（`tools/call` 请求参数）：

```json
{"name":"library_search","arguments":{"queries":["upload retry budget","UPLOAD_RETRY_LIMIT"]}}
```

```json
{"name":"session_search","arguments":{"queries":["upload retry budget"],"project":true}}
```

可选的读取时段落筛选（`System One: Decide`）与 1–4 页字段提取（`Clairic-Flash`）：

```sh
export AGENT_WHISKER_RERANK_URL='http://127.0.0.1:8788/v1/systemone#choice'
export AGENT_WHISKER_RERANK_MODEL='vllm-d3-lite'
agent-whisker search "upload retry budget"

export AGENT_WHISKER_EXTRACT_URL='http://127.0.0.1:18093/v1/systemone'
agent-whisker extract "$DOC_ID" --pages 1,2 --fields '{"invoice_total":{"type":"number"}}' --source-only
```

## 基准评测与项目边界

检索基准在 Apple Silicon、Node `26.13.1` 与 SQLite FTS5（分词器版本 `t3`）上运行，直接评测检出的原始证据。在 LongMemEval-S（共 500 题，每题约 50 个会话的独立存储，其中 470 题含标准证据会话）中，`strict@5` 要求前五条结果包含该题的**全部**证据会话，`hit@5` 要求至少命中一条。

| 基准 | 读取方式 | 结果 |
| --- | --- | --- |
| LongMemEval-S | 词法会话检索（`store.searchSessions`） | `strict@5` 为 82.3%（387/470）；`hit@5` 为 95.3%；p50 约 6–11 ms |
| ADEBENCH `sets/quick` | 仅词法检索（`rerank=off`） | 核心分 38.7 / 55 |
| ADEBENCH `sets/quick` | 词法检索 + 读取时 System One: Decide | 核心分 42.1 / 55 |
| ADEBENCH `sets/public2`（36 题） | 词法检索 + 读取时 System One: Decide | 核心分 43.5 / 55 |

在 ADEBENCH `v0.2.17` 中，外部适配器经 CLI 导入数据，通过 stdio 查询 `agent-whisker mcp`（`tools/list` 默认七个工具定义共 9,234 字节；会话检索中位耗时 5 ms，文档为 16 ms）。

范围边界：MCP 仅提供只读检索（导入与维护通过 CLI 或后台同步服务执行）；导入另一份写有新数值的独立文件时，两份文档均按原貌保留在检索结果中（ADEBENCH `updates`：3.3/10）；PDF 导入读取已有文本层，单份原始 PDF 上限 256 MiB（非 PDF 源文件与提取文本上限 64 MiB），不内置自动 OCR。

## 包结构与拓扑

`packages/` 下包含九个工作区子包：

- **运行时依赖图（`cli` → `{mcp, service, core}`，`{mcp, service}` → `core`）。** `core` 负责存储、FTS5 索引、`jieba-wasm` 分词、段落重排与页面提取；`mcp` 提供只读 stdio 服务；`service` 负责后台索引与会话同步；`cli` 提供 `agent-whisker` 命令与安装器。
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
