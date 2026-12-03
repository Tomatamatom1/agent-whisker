# @agent-whisker/herdr-plugin

English · [简体中文](README.zh-CN.md)

This package provides two integrations. The Herdr TUI uses a plugin manifest; the Herdr app uses a separate status mod. Neither talks directly to the store.

## Herdr TUI

`herdr-plugin.toml` declares `platforms = ["macos"]`: at startup it runs `agent-whisker service ensure`, which starts the LaunchAgent when it is stopped, and when a pane's agent status changes it runs `agent-whisker nudge --from-herdr`, which skips the nudge while the event's `agent_status` is `working` or `blocked`. On macOS, preview setup with `agent-whisker install --dry-run`, then select `agent-whisker install --apply herdr-plugin` after installing the CLI launcher.

## Herdr app

The `app-mod/` dialog shows store, device, local project, index, and service status. It runs `~/.local/bin/agent-whisker status --json` when opened or refreshed, with the focused terminal's directory when it is local. It does not poll. Open it with the app command `mod.open` and arguments `{"name":"agent-whisker"}`.

Use `agent-whisker install --apply herdr-mod` on macOS after installing the launcher and opening the Herdr app once. The installer validates the files with `herdr-app check` before installing them into `mods/agent-whisker` under `HERDR_APP_HOME` (default: `~/.config/herdr-app`). It refuses to overwrite a mod it does not recognize.
