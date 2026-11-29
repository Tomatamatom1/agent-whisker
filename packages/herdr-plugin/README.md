# @agent-whisker/herdr-plugin

English · [简体中文](README.zh-CN.md)

This package provides two integrations. The Herdr TUI uses a plugin manifest; the Herdr app uses a separate status mod. Neither talks directly to the store.

## Herdr TUI

`herdr-plugin.toml` calls `agent-whisker nudge --from-herdr` when a pane's agent status changes and `agent-whisker service ensure` at startup. On macOS, preview setup with `agent-whisker install --dry-run`, then select `agent-whisker install --apply herdr-plugin` after installing the CLI launcher.

## Herdr app

The `app-mod/` dialog shows store, device, local project, index, and service status. It runs `~/.local/bin/agent-whisker status --json` when opened or refreshed, with the focused terminal's directory when it is local. It does not poll. Open it with the app command `mod.open` and arguments `{"name":"agent-whisker"}`.

Use `agent-whisker install --apply herdr-mod` on macOS after installing the launcher and opening the Herdr app once. The installer validates the files with `herdr-app check` before installing them into `mods/agent-whisker` under `HERDR_APP_HOME` (default: `~/.config/herdr-app`). It refuses to overwrite a mod it does not recognize.
