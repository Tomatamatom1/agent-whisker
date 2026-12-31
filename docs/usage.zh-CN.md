# agent-whisker 使用指南

[首页](../README.zh-CN.md) · [English](usage.md) · [技术说明](native.zh-CN.md)

[搜索与阅读](#搜索与阅读) · [更新](#增量更新) · [失败分析](#文件历史失败记录与分析) · [归档](#归档与恢复原始会话) · [MCP](#mcp) · [会话证据](#可选的会话证据检索) · [pi](#在-pi-中调用一次) · [迁移](#从-03-迁移)

## 选择程序和资料库

先按[快速上手](../README.zh-CN.md#快速上手)编译。以下命令从仓库根目录运行。`aw` 指向可执行文件。把 `$DOC_ID`、`$SESSION_ID` 和示例目录换成实际值。检索结果中的 `doc` 和 `session` 可以直接用作编号。

```sh
aw="$PWD/target/release/agent-whisker"
"$aw" init
"$aw" status
```

默认资料库在 `~/.agent-whisker-duckdb`。要另建资料库，可在 `init` 前把 `AGENT_WHISKER_HOME` 设为绝对目录，或在每次调用时都传 `--home /绝对路径`。MCP 客户端也要指定相同目录。`init` 可以再次运行。旧版 Node 资料库请用[迁移流程](#从-03-迁移)。

如果希望在各个目录下都能直接调用 `agent-whisker`，在仓库根目录执行 `cargo install --locked --path crates/cli`。用 `command -v agent-whisker` 核对实际路径。在下方示例里可以改用 `aw="$(command -v agent-whisker)"`。

### 重现首页示例

[演示脚本](../examples/rollout/demo.sh)只读取[五条虚构消息](../examples/rollout/zh-CN/editor.jsonl)。下面把相同的操作拆开，保留临时库，便于继续核对第 2 条答复和第 4 条更正。条目编号从 0 开始。

```sh
demo="$(mktemp -d)"
"$aw" --home "$demo" init
"$aw" --home "$demo" sessions sync --harness claude --root examples/rollout/zh-CN
"$aw" --home "$demo" retrieve SHIP-42 --trace --json
"$aw" --home "$demo" sessions read editor-zh-CN --at 4 --before 4
```

`hits[0].revisions[0].revises_at` 指向旧答复的编号 `2`。工具会保留两条原话。遇到明显换题或新问题时，追踪会停下。详见[更正线索的范围](native.zh-CN.md#追踪用户更正)。

## 搜索与阅读

```sh
"$aw" ingest ./runbooks
"$aw" search '"retry budget"' --json
"$aw" read "$DOC_ID" --chunk 0 --after 1
"$aw" grep -F "UPLOAD_RETRY_LIMIT"
"$aw" sessions sync
"$aw" sessions search "deployment rollback" --role user --limit 8
"$aw" sessions read "$SESSION_ID" --at 12 --before 2 --after 2
```

- 用引号把问题作为一个命令行参数传入。多个参数代表不同问法。英文短语加双引号要求单词按顺序相邻。检索支持英文词干和代码标识符拆分，`parseHTTPResponse` 和 `parse_http_response` 可以互相匹配。
- 中文与代码之间不用加空格。普通查询支持常见简繁字形互搜。用 `“会话文件”` 或 `「會話檔案」` 可要求原文逐字匹配。引文始终保留原始写法。
- `ingest` 可直接读取 UTF-8 文本和 Markdown。PDF 文字层需要 `pdftotext`，可用 `read --page 2` 读第 2 页。Office 文件、EPUB 和 HTML 使用支持相应格式的本地 `pandoc` 转换。加 `--ocr` 可用 `tesseract` 识别图片中的英文。纯扫描 PDF 需要先补文字层。
- 用 `project add` 注册项目根目录，通过 `ingest --scope project` 导入限本项目读取的文档。用户文档在各工作目录间共享。排除目录只影响后续导入。新版也会遵守现有的 `.agent-whisker-exclude` 标记。
- `sessions sync` 采集 Claude Code、Codex、pi 和 DeepSeek Harness 日志。`AGENT_WHISKER_AGENTS` 可限制采集和显示的程序。Antigravity 历史可从旧库转存或从导出的 JSONL 导入。默认只搜索主会话对话。用 `--role all --subagents` 包含工具和子会话。
- `service run` 在前台持续同步，`nudge` 提醒服务提前检查，`service stop` 停止服务。命令行也能独立工作。`doctor` 检查引用关系，`index repair` 从留存文本重建检索索引。

## 增量更新

新库默认支持中文。已有 Rust 版数据库只需运行一次 `agent-whisker index upgrade`，直接在原库里用留存文本补齐索引。`index status --json` 中的 `index.han` 表示是否就绪。macOS 升级脚本会自动处理这一步。

重复运行 `ingest` 即可导入变化的文件。文件没有变化时复用原文和索引。只有时间变化时先核对内容哈希。只改标题时更新标题所在段落的索引。原文件始终只读。返回的 `reused`、`updated`、`units` 分别表示复用正文的文件数、元数据变动的文件数、新写入的段落或会话条目数。

在 macOS 和 Linux 上，`service run` 让各客户端共用同一个本机数据库进程。已有原生 launchd 服务的 Mac 可以在源码仓库里运行 `python3 -I -B scripts/upgrade-macos.py`。脚本构建新程序、保留上一版、重新加载服务，并确认数据库文件身份与内容一致性。脚本接受两个可选的位置参数，依次是候选程序路径和用于保留升级前数据库副本的新目录。无需重装各家的客户端插件。已在运行的 MCP 客户端重新连接后就能看到新工具。

## 文件历史、失败记录与分析

```sh
"$aw" sessions files --file src/main.rs --action edit --project
"$aw" sessions tools --tool Write --status failed --limit 10
"$aw" sessions failures --harness codex --context 3 --trace
"$aw" sessions sql "SELECT harness, tool, count(*) AS n FROM failures GROUP BY harness, tool ORDER BY n DESC LIMIT 10"
"$aw" sessions read "$SESSION_ID" --at 12 --after 3
```

用返回的 `session` 和 `at` 回看原文。文件历史按时间列出工具请求过的操作，包括失败的尝试。它识别明确的路径参数和补丁文件头，无法推断任意 shell 命令实际改动了哪些文件。只有同一会话里唯一的调用 ID 才能关联结果。找不到对应调用的失败仍会列出。

旧库先运行一次 `agent-whisker index upgrade`。要补回旧调用 ID，可再运行 `agent-whisker sessions link-tools`。它用原始日志逐条核对已留存的工具记录，跳过缺失或不一致的会话，保留原引文位置。大库可能需要几分钟，可用 `--harness` 限制范围。详见[分析表、筛选条件与限制](native.zh-CN.md#会话分析)。

加上 `--trace` 可查看同一轮中参数相同的重试，以及期间有返回的文件操作。`retry_returned` 只说明重试有返回且未记录错误。要判断问题是否解决，请回看测试或验证结果。`session_sql` 仅支持[受限的元数据查询](native.zh-CN.md#只读-sql)，可读 `sessions`、`messages`、`tool_calls`、`file_history`、`failures`，不能读取消息正文。

## 归档与恢复原始会话

```sh
"$aw" sessions archive "$SESSION_ID" --out "$HOME/session.awz"
"$aw" --home "$HOME/recovered-index" init
"$aw" --home "$HOME/recovered-index" sessions restore "$HOME/session.awz" --out "$HOME/recovered-logs"
```

单个会话归档包含已收录的子会话。将会话 ID 换成 `--all` 可选择全部已启用的会话，也可加 `--harness codex`。有改动时先同步。如果所选原始日志缺失或已变化，导出会中止。归档保存**未脱敏、未加密的原始日志**，含成功工具输出等私密数据，请和原件一样妥善保管。默认不在后台归档。

恢复时先校验归档，将日志原样解到新目录，再加入指定库供检索。建议使用新库或没有相同会话的库。已有会话、已遗忘会话和已存在的目标路径都受保护。恢复不会改写客户端的会话目录。遗忘索引中的会话不会删除独立备份和解出的日志。详见[归档格式与恢复限制](native.zh-CN.md#会话归档)。

## MCP

在 stdio 客户端里填写稳定的二进制绝对路径，参数用 `mcp`。各客户端连接同一个库。MCP 只提供只读工具，每次请求读取一份一致快照，不执行任意 SQL。

```json
{
  "mcpServers": {
    "agent-whisker": {
      "command": "/absolute/path/to/agent-whisker",
      "args": ["mcp"],
      "env": { "AGENT_WHISKER_MCP_PROFILE": "evidence" }
    }
  }
}
```

在 [Codex 的 `config.toml`](https://developers.openai.com/codex/mcp/) 中使用下面的 TOML 格式。使用 pi 时可以[直接生成配置](#在-pi-中调用一次)。

```toml
[mcp_servers.agent-whisker]
command = "/absolute/path/to/agent-whisker"
args = ["mcp"]

[mcp_servers.agent-whisker.env]
AGENT_WHISKER_MCP_PROFILE = "evidence"
```

使用独立资料库时，把两种配置中的 `args` 都改成 `["--home", "/absolute/path/to/collection", "mcp"]`。修改后重新连接。`evidence` 是离线配置。如果省略配置名，默认的 `standard` 也离线，按需传 `evidence: true` 可获取更多对话上下文。

| 用途 | 工具 |
| --- | --- |
| 一次搜索文档和会话，带原文出处 | `retrieve` |
| 文档 | `library_search`、`library_read`、`library_catalog`、`library_grep` |
| 历史对话 | `session_search`、`session_read`、`session_grep` |
| 按程序、日期或角色统计 | `session_stats` |
| 文件操作、调用和错误上下文 | `session_files`、`session_tools`、`session_failures` |
| 会话元数据的受限只读查询 | `session_sql` |

检索结果只作为历史资料。`confident: true` 表示关键词全部匹配，使用前还要核对原文。失败次数只统计日志明示的工具错误。会话文本有长度上限，已知格式的令牌会被遮盖，其他私密信息仍可能存在。请像保护原始日志一样保护数据库和迁移文件。

## 可选的会话证据检索

在 `retrieve` 上按需启用。以下选项均不改变留存正文，旧会话无需重新导入。

```sh
"$aw" retrieve "发票导出最后在哪跑" --corpus sessions --evidence --json
"$aw" retrieve "发票导出" --session "$SESSION_ID" --packing compact --max-bytes 3072 --json
"$aw" retrieve "Where does photo sorting run now?" --rephrase "整理照片" --windows --evidence --json
```

MCP 参数为 `evidence: true`、`windows: true` 和 `rephrase: "整理照片"`。前两项分别补充问答与更正线索、比较长消息内的相邻段落。第三项由调用方给出另一种说法，只补充有余量的会话结果。使用前请核对说话人、时间和[关联范围](native.zh-CN.md#会话证据实验)。

用 `session` 锁定一个会话，或用 MCP 的 `cwd` 指定绝对目录及其子目录。`evidence` 和 `decision` 配置默认用 `packing: "balanced"`，空间不足时尽量把问答和后续进展放在一起。想省去额外上下文可以用 `"compact"`，按原排序依次选取可用 `"ranked"`。首条引文保持不变，后来的消息可能讲的是另一件事。

长会话里，增强配置会从首批命中之外找原始请求、改口和后续结果。返回组数仍受 `limit` 限制。条数设得太低，即使字节还有余量也可能漏掉更正或结果。查决策历史可保留默认六组。详见[候选选择与开销](native.zh-CN.md#候选选择与开销)。

在 MCP 服务环境里设置 `AGENT_WHISKER_MCP_PROFILE=evidence` 可默认开启两项本地增强。需要在线复核时，给每个资料库单独设置 `AGENT_WHISKER_MCP_PROFILE=decision`、`AGENT_WHISKER_DECISION_URL`（完整端点）和 `AGENT_WHISKER_DECISION_MODEL`（模型或路由名）。`retrieve` 可能将检索主题和最多六条助手追问发送到[指定的 Decision 网关](native.zh-CN.md#decision-网关)，其中可能包含私密内容。敏感查询请传 `decision: false`。命令行检索和采集始终离线。

想沿着一次直接答复找后续改口，可在 `retrieve` 传入 `trace: true`。想看失败后有哪些文件操作和同参数重试，可在 `session_failures` 传入 `trace: true`。两者都支持命令行 `--trace`。这些线索供回查原始记录，不能单凭返回状态判断故障已修复。

## 在 pi 中调用一次

原生工具 `retrieve` 在同一份只读快照中检索文档和会话。传入一个中文、英文或中英混排的问题，就能拿到原文、出处以及可用的相邻对话。命令行也可以这样查询。

```sh
"$aw" retrieve "bicycle chain" --json
"$aw" retrieve "如何判断服务锁的 SQLite 错误码" --json
"$aw" mcp --pi-config
```

将打印的服务条目合并到 pi 的 `mcpServers` 配置中，配置文件是 `mcp.json`。命令只打印当前二进制和数据库路径，不改本机设置。生成配置前请先选好长期使用的库。服务名为 `agent-whisker` 时，在 [pi Codemode](https://docs.earendil.com/pi/latest/codemode) 里直接运行下面的脚本。

```js
const r = await tools.mcp__agent_whisker__retrieve({query: "bicycle chain", max_bytes: 2048})
if (r.isError) throw Error(r.content[0].text)
return r.structuredContent
```

服务还在连接时，pi 也能通过描述看到工具名。脚本只返回一次结构化结果。[检索说明](native.zh-CN.md#一次调用检索)列出了筛选条件、词项覆盖、预算和使用限制。

## 从 0.3 迁移

旧版已归档。需要转存时，在源码仓库里运行 `pnpm --dir archive/node-0.3 install --frozen-lockfile` 准备旧版依赖。请使用私有临时目录，目标须为已初始化的空白新版库。明文转存文件用于迁移，完整回滚仍需保留旧库。

```sh
transfer="$(mktemp -d)"
node archive/node-0.3/packages/core/export-native.ts "$HOME/.agent-whisker" "$transfer/records.jsonl"
"$aw" --home "$HOME/.agent-whisker-duckdb" init
"$aw" --home "$HOME/.agent-whisker-duckdb" import "$transfer/records.jsonl"
"$aw" --home "$HOME/.agent-whisker-duckdb" doctor
```

若导出工具报告投影过期，先在旧库运行 `node archive/node-0.3/packages/cli/src/main.ts status`。转存包含当前可见的公开和个人文档、每个能映射的项目的一个本机目录、已启用程序的留存会话和已遗忘会话的标记。敏感或已删除的文档、历史文档版本、无法映射的项目、模型索引、任务记录及安装配置均跳过。保留旧库，完成后删除临时明文文件。

如果已迁入早期 Rust 版，可单独补齐原文件哈希。只更新文档编号和版本都匹配、且尚无文件标记的记录。新转存默认包含这些哈希。

```sh
transfer="$(mktemp -d)"
node archive/node-0.3/packages/core/export-native.ts "$HOME/.agent-whisker" "$transfer/hashes.jsonl" --file-hashes
"$aw" --home "$HOME/.agent-whisker-duckdb" import --file-hashes "$transfer/hashes.jsonl"
```
