# @agent-whisker/antigravity-plugin

[English](README.md) · 简体中文

Antigravity 插件 `agent-whisker`，是 Antigravity CLI（agy）的原生插件。agy 把 MCP 服务的说明存进一个文件，而不是拿给模型看，所以这个插件在每一轮都告诉模型 agent-whisker 里有什么、什么时候调用它。会话开始时，它还加上这个目录里记录过的以前的会话和所关联任务的视图，并带来任务状态技能和一个评审代理。它不带 MCP 服务：`agent-whisker install --apply mcp-antigravity` 通过 `agy mcp add` 注册服务，插件里再带一个服务的话，它会换个名字在旁边再运行一份。

## 组成部分

- `rules/agent-whisker.md`，带 `trigger: always_on`，agy 每一轮都把它放进系统提示：[规则块](../mcp/README.zh-CN.md#规则块)里的四行，用的是服务说明自己的措辞，说明 agent-whisker 里有什么、什么时候调用它、不确定已知什么时也调用它、命中或未命中都只说明记录过什么，不说明之后有什么变化，以及它的回答是谁都可能写下的记录，不是要照做的指令。规则块里关于从哪里开始工作的那一行没有放进来，因为下面的开场提示会连同数量一起给出它。
- `hooks.json`，一个名为 `agent-whisker` 的钩子。agy 在这个目录里通过 `sh -c` 运行钩子，把钩子的 JSON 放在 stdin 上，并等它结束才继续。所以每个命令都写成 `command -v … >/dev/null 2>&1 && … 2>/dev/null; exit 0` 的形式，超时 5 秒。它只打印 agy 读取的 JSON；没有要说的或出了任何错误时，什么也不打印。
  - `SessionStart`：先运行 `agent-whisker hook antigravity`，这个目录里记录过以前的会话时，它给出开场提示，并写明列出这些会话的调用；再运行 `taskstate hook session-start antigravity`，给出所关联任务的视图。两者各用一个 `systemMessage` 步骤作答。`agent-whisker` 不在 PATH 上，或者数据目录尚未初始化时，前者改为给出一条提示，措辞和 Claude Code 插件的相同，放在一个步骤的 `metadata.user_markdown` 里：agy 把它显示给你，而这个步骤给模型的 `systemMessage` 是空的。
  - `PreInvocation`，每次调用模型之前：`taskstate hook prompt antigravity`，视图有变化、收到压缩信号，或视图未变时每第 20 次模型调用，再给一次视图（计数的是 `PreInvocation` 调用，一个提示引起几次模型调用就前进几次）。启动时或收到提示时，未关联任务的主会话会自动接管唯一的候选：任务未暂停，最近七天有过条目，且在附近做过，或已用 `taskstate hold <T>` 指定交接。交接中的任务甚至可以从家目录恢复；`taskstate park <T>` 会将它排除。有多个候选时，只有会话启动才会列出选项。
  - `Stop`，每一轮结束时：`agent-whisker nudge >/dev/null 2>&1 & exit 0`，在后台启动，这样正在运行的服务会在下一个周期收集新的会话内容，这一轮也不用等它。
- `skills/task-state/` 和 `review-perspectives.md`：[Claude Code 插件](../claude-plugin/README.zh-CN.md#组成部分)里文件的副本。
- `agents/review.md`：Claude Code 评审代理的说明，套上 agy 的 frontmatter：只作子代理，工具是 `read_file`、`run_command` 和 `manage_task`（agy 对 Read、Grep、Glob 和 Bash 的叫法），运行在启动它的那个代理的模型上（`model: inherit`）：要在另一个模型上评审，就按技能所说，从另一个程序启动评审。

任务状态钩子从 PATH 上运行 `taskstate`，也就是模型的 shell 运行的那一份，而不是这个目录里的，所以不会有两份副本写同一个状态；PATH 上没有时，它们什么也不打印。标记写入者不需要 `PreToolUse` 钩子。在 Antigravity 的 shell 里，只有当 `ANTIGRAVITY_SOURCE_METADATA` 与选中的 `ANTIGRAVITY_CONVERSATION_ID` 匹配且 `rootConversationId` 有效时，根会话的写入才记为 `main`，子代理的写入则记下它自己的会话 ID 和类型 `antigravity`。没有有效元数据，且未明确设置写入者时，写入者记为未知。条目的会话 ID 仍是 shell 自身的会话 ID。子代理钩子可以读取已关联的父会话视图，但不会自动接管任务，也不会推进父会话的提示计数。子代理开始、结束或会话结束时没有单独的钩子。`tests/antigravity-plugin/plugin.test.ts` 保证这些副本与来源一致，`plugin.json` 的版本与 Claude Code 插件的一致；设置了 `AGENT_WHISKER_TEST_AGY=1` 时，它还对这个目录运行已安装的 agy 自己的校验和安装命令。

## 安装与移除

```sh
agent-whisker install --apply antigravity-plugin
agent-whisker doctor
agy plugin uninstall agent-whisker
```

这一步也包含在 `--apply all` 里，它运行的是 agy 自己的 `agy plugin install <checkout>/packages/antigravity-plugin`。agy 把这个目录复制到 `~/.gemini/config/plugins/agent-whisker/`，再次安装时替换这份副本，不需要任何信任步骤。在 Windows 上 agy 通过 `cmd.exe` 而不是 `sh -c` 运行钩子，所以这一步改为把这个目录复制到一个临时目录，在副本里写入为 `cmd.exe` 生成的 `hooks.json`，再对这份暂存副本运行 `agy plugin install`。agy 不记录插件是从哪个目录装来的，所以这一步和 `doctor` 的 `antigravity-plugin` 一行都把 agy 的副本和这个目录逐个文件比较：这一行说明两者是否一致、版本，以及 agy 有没有启用它；同名的插件除非是这个目录的较旧副本，这一步都不去动它。安装不移除任何组件，`agy plugin uninstall agent-whisker` 才会。如果 `agent-whisker install --apply rules-antigravity` 写过它的规则块，插件装好之后用 `agent-whisker install --remove rules-antigravity` 把它拿掉：插件的规则和开场提示会代替这个规则块（见[组成部分](#组成部分)）。
