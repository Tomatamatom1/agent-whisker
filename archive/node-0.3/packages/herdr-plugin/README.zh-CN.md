# @agent-whisker/herdr-plugin

[English](README.md) · 简体中文

这个包提供两种集成。Herdr TUI 使用插件清单；Herdr 应用使用一个单独的状态 mod。两者都不直接访问存储。

## Herdr TUI

`herdr-plugin.toml` 声明 `platforms = ["macos"]`：启动时运行 `agent-whisker service ensure`，在 LaunchAgent 停止时把它启动起来；窗格里 agent 的状态变化时运行 `agent-whisker nudge --from-herdr`，事件的 `agent_status` 为 `working` 或 `blocked` 时跳过这次 nudge。在 macOS 上，先用 `agent-whisker install --dry-run` 预览设置，装好 CLI 启动脚本后，再选择 `agent-whisker install --apply herdr-plugin`。

## Herdr 应用

`app-mod/` 对话框显示存储、设备、本地项目、索引和后台服务的状态。每次打开或刷新时，它运行 `~/.local/bin/agent-whisker status --json`；当前聚焦的终端在本机时，就在该终端的目录里运行。它不轮询。用应用命令 `mod.open` 和参数 `{"name":"agent-whisker"}` 打开它。

在 macOS 上装好启动脚本、并打开过一次 Herdr 应用之后，运行 `agent-whisker install --apply herdr-mod`。安装程序先用 `herdr-app check` 校验这些文件，再把它们装进 `HERDR_APP_HOME`（默认 `~/.config/herdr-app`）下的 `mods/agent-whisker`。它不会覆盖一个它不认识的 mod。
