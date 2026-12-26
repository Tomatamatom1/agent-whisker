# 文档

Rust 版请看[新版设计与检查](native.zh-CN.md)。以下内容适用于 Node 版。

[项目 README](../README.zh-CN.md) · [AGENTS.md](../AGENTS.md) · [English](README.md) · 简体中文

本页是一张地图：找到任务，打开指南，运行命令。命令都写启动脚本的名字；在没有启动脚本的检出目录里，用 `node packages/cli/src/main.ts` 代替。

README、各包指南、本页、架构页、路线图，以及内容评测和调用流程评测的说明页，都以英文写成，旁边各有一份随之修改的中文版（`*.zh-CN.md`）。

## 按任务查找

| 我想要…… | 指南 | 命令 |
| --- | --- | --- |
| 从源码安装，并接入你 Mac 上的 agent | [README](../README.zh-CN.md)、[CLI](../packages/cli/README.zh-CN.md#安装与诊断) | `install --dry-run`，然后 `install --apply all`，再运行 `agent-whisker doctor` |
| 看看 Codex、pi、Antigravity 或 dsh 在 MCP 服务之外还得到什么、得不到什么 | [CLI](../packages/cli/README.zh-CN.md#各-agent-程序) | `install --apply all`，再运行 `agent-whisker doctor` |
| 添加文档，或把某个文件夹排除在文档库之外 | [CLI](../packages/cli/README.zh-CN.md#导入) | `agent-whisker ingest <path>`；`agent-whisker exclude add <dir>`，它在文件夹里放一个名为 `.agent-whisker-exclude` 的空文件 |
| 给一个项目配上它自己的文档 | [CLI](../packages/cli/README.zh-CN.md#项目) | `agent-whisker project add`、`agent-whisker project path add <project-id>` |
| 在终端里检索文档或会话 | [CLI](../packages/cli/README.zh-CN.md) | `agent-whisker search <query>…`、`agent-whisker sessions search <query>…` |
| 在一个终端界面里查看任务、文档库、会话和接入状态 | [CLI](../packages/cli/README.zh-CN.md#终端界面) | `agent-whisker tui` |
| 在客户端里手动注册 MCP 服务 | [MCP](../packages/mcp/README.zh-CN.md#手动注册) | `claude mcp add --scope user agent-whisker -- <launcher> mcp` |
| 让 agent 在该调用工具时调用 | [CLI](../packages/cli/README.zh-CN.md#各-agent-程序)、[MCP](../packages/mcp/README.zh-CN.md#规则块) | `install --apply all`；`AGENT_WHISKER_LIBRARY_DESCRIPTION` |
| 记录任务的预期和检查 | [Claude Code 插件](../packages/claude-plugin/README.zh-CN.md) | `taskstate open`、`taskstate run --for <E> -- <command>` |
| 另一个会话有新条目或不再变化时被唤醒 | [CLI](../packages/cli/README.zh-CN.md#等待另一个会话) | 在后台运行 `agent-whisker sessions wait <session>` |
| 在 pi 里使用 `/agent-whisker` 命令 | [pi 扩展](../packages/pi-extension/README.zh-CN.md) | `install --apply pi-package` |
| 找到措辞或语言和查询不同的段落 | [CLI](../packages/cli/README.zh-CN.md#安装与诊断)、[语义检索](../packages/core/README.zh-CN.md#语义检索) | `AGENT_WHISKER_EMBED_URL`、`AGENT_WHISKER_EMBED_MODEL`；`agent-whisker index embed` |
| 为文档检索加上重排，或关闭重排 | [CLI](../packages/cli/README.zh-CN.md#外部工具)、[重排](../packages/core/README.zh-CN.md#重排) | `AGENT_WHISKER_RERANK_URL`、`AGENT_WHISKER_RERANK_MODEL`；`AGENT_WHISKER_RERANK=off` |
| 使用 Magpie 或 Herdr | [CLI](../packages/cli/README.zh-CN.md#安装与诊断)、[Herdr](../packages/herdr-plugin/README.zh-CN.md) | `install --apply mcp --via magpie`；`install --apply herdr-plugin,herdr-mod` |
| 修复损坏的派生文件，或检查后台服务 | [CLI](../packages/cli/README.zh-CN.md#安装与诊断)、[后台服务](../packages/service/README.zh-CN.md) | `agent-whisker index repair`、`agent-whisker service status` |
| 支持一种新的文件类型 | [core](../packages/core/README.zh-CN.md#添加一种文件类型) | 在 `packages/core/src/extractors.ts` 里加一行，并附上测试数据 |
| 接入一个 agent 程序的会话 | [core](../packages/core/README.zh-CN.md#接入一个-agent-程序) | 在 `packages/core/src/session-files.ts` 的 `SESSION_SOURCES` 里加一行，并附上虚构的测试数据 |
| 评测工具调用流程 | [调用流程](../evals/flow/README.zh-CN.md) | `node evals/flow/run.ts` |
| 交付之前检查一项改动 | [package.json](../package.json) | `run typecheck`、`run lint`、`node --test <files>`；CI 运行 `run check` |

`search` 和 `sessions search` 把每个位置参数当作一条查询，最多 8 条，每条最多 1024 个 UTF-8 字节。用引号把多个词作为一条查询，例如 `agent-whisker search "audit risk"`。

参阅[查找决定并核实出处](epistemic-retrieval.zh-CN.md)，了解如何定义双语术语、追踪决策变化并核对问题是否有证据。

## 指南与设计

- 各包：[CLI](../packages/cli/README.zh-CN.md)、[MCP](../packages/mcp/README.zh-CN.md)、[core](../packages/core/README.zh-CN.md)、[后台服务](../packages/service/README.zh-CN.md)、[pi 扩展](../packages/pi-extension/README.zh-CN.md)、[Herdr](../packages/herdr-plugin/README.zh-CN.md)、[Claude Code 插件](../packages/claude-plugin/README.zh-CN.md)、[Antigravity 插件](../packages/antigravity-plugin/README.zh-CN.md)、[dsh 插件](../packages/dsh-plugin/README.zh-CN.md)。
- [架构](architecture.zh-CN.md)：包拓扑、存储布局、共享代码。
- [路线图](roadmap.zh-CN.md)：接下来做什么（“现在”“下一步”“远景”）、明确不做什么，以及两者的依据。
- [代码对照表](code-map.md)：设计参考的 pi 包里的段落，用 `node scripts/code-map.ts --check` 校验；只有英文版。
- 评测：[内容检索](../evals/content/README.zh-CN.md)、[工具调用流程](../evals/flow/README.zh-CN.md)。
