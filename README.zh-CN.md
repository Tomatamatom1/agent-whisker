<div align="center">

<picture>
  <source media="(prefers-reduced-motion: no-preference)" srcset=".github/assets/agent-whisker.webp">
  <img src=".github/assets/agent-whisker.png" width="100%" alt="agent-whisker">
</picture>

**本地检索编程会话和文档，直达原文。**

**[快速上手](#快速上手)** · [MCP](#接入-mcp) · [命令行](docs/usage.zh-CN.md) · [工作原理](docs/native.zh-CN.md)

[English](README.md) [![CI](https://github.com/Tomatamatom1/agent-whisker/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Tomatamatom1/agent-whisker/actions/workflows/ci.yml) Rust · DuckDB

</div>

**「新编辑器周五到底要不要全量开放？」**

在[示例会话](examples/rollout/zh-CN/editor.jsonl)里，用户先同意全量开放，两条消息后又改了主意。

| # | 会话原文 |
| --- | --- |
| [`#1`](examples/rollout/zh-CN/editor.jsonl#L2) | *助手*　周五要给所有用户开放吗？ |
| [`#2`](examples/rollout/zh-CN/editor.jsonl#L3) | *用户*　对，全量开放。 |
| [`#4`](examples/rollout/zh-CN/editor.jsonl#L5) | *用户*　**更正，周五先开 5%。** 移动端还有闪屏问题。 |

运行 `agent-whisker retrieve SHIP-42 --trace`，就能看到 `#4` 可能是对 `#2` 的更正。你可以回到原会话核对措辞、发言人和上下文。在终端或接入只读 MCP 的助手里，都可以用中文、英文或中英混排检索。

## 快速上手

从 `main` 分支构建。需要 Rust 1.91 或更新版本、Cargo 和 C++17 编译器。首次构建会编译 DuckDB。已经在用 0.3 的话，请先看[旧版 Node 迁移指南](docs/usage.zh-CN.md#从-03-迁移)。

```sh
git clone https://github.com/Tomatamatom1/agent-whisker.git
cd agent-whisker
cargo build --release --locked
sh examples/rollout/demo.sh zh-CN
```

在输出里找 `#4 user (possible revision of #2)`。[演示脚本](examples/rollout/demo.sh)只读取随仓库提供的示例，退出时会清理临时库。无需 API 密钥或模型。[逐步运行示例](docs/usage.zh-CN.md#重现首页示例) · [安装到 PATH](docs/usage.zh-CN.md#选择程序和资料库)

## 检索自己的资料

在仓库根目录建一个资料库，先用刚下载的项目文档试一次检索。

```sh
aw="$PWD/target/release/agent-whisker"
"$aw" init
"$aw" ingest ./docs
"$aw" retrieve "Decision 网关"
```

再选择一个常用工具导入会话。使用 Claude Code、pi 或 DeepSeek Harness 时，把 `codex` 换成 `claude`、`pi` 或 `dsh`。再次执行 `sessions sync` 即可增量读取本机日志。

```sh
"$aw" sessions sync --harness codex
"$aw" retrieve "部署回滚" --trace
"$aw" sessions failures --context 2 --trace
```

默认资料库位于 `~/.agent-whisker-duckdb`。如果要隔离不同项目或私人会话，请在导入前[指定独立资料库](docs/usage.zh-CN.md#选择程序和资料库)。请像保护原始日志一样保护索引。

## 接入 MCP

把下面的条目加入客户端的 stdio MCP 配置。将 `command` 换成 `echo "$aw"` 打印的绝对路径。客户端和命令行应指向同一个资料库。[Codex TOML 和 pi 配置 →](docs/usage.zh-CN.md#mcp)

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

重新连接后，可以直接问助手。

> 用 Whisker 找到我们上次讨论部署回滚的会话。引用当时的决定和后续更正，附上会话 ID 和消息位置。

| 想查什么 | 从哪里开始 | 详细说明 |
| --- | --- | --- |
| 长会话里改过几次的决定 | `retrieve` 加 `trace: true` | [答复和更正](docs/usage.zh-CN.md#可选的会话证据检索) |
| 引文的出处和上下文 | `session_read` 或 `library_read` | [定位与筛选](docs/usage.zh-CN.md#搜索与阅读) |
| 文件操作和失败后的重试 | `session_files` 和 `session_failures` | [工具调用、失败记录与 SQL](docs/usage.zh-CN.md#文件历史失败记录与分析) |
| 完整的原始会话日志 | 命令行 `sessions archive` 和 `sessions restore` | [归档与恢复](docs/usage.zh-CN.md#归档与恢复原始会话) |

**上面的配置全程离线检索。** 可选的 [Decision 网关](docs/native.zh-CN.md#decision-网关)能复核简短的检索主题和最多六条助手追问，其中可能包含私人信息。启用网关后，单次查询传 `decision: false` 可以保持离线。会话归档保留未经脱敏、未经加密的原始日志。

## 项目资料

[升级](docs/usage.zh-CN.md#增量更新) · [基准测试](docs/native.zh-CN.md#测量结果) · [开发指南](AGENTS.md) · [安全反馈](SECURITY.md) · [许可证](LICENSE)
