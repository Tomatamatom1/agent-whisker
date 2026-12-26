# @agent-whisker/claude-plugin

任务钩子默认关闭。下文中的任务视图、自动关联和写入者标记只在启动宿主时设置了 `AGENT_WHISKER_TASK_STATE=on` 才会生效。手动命令仍可用。

[English](README.md) · 简体中文

Claude Code 插件 `agent-whisker`。它让 agent 看到自己手上任务的状态：目标、动手前写下的预期、工具观察到的检查、agent 的声明，以及评审得出的结论。钩子把所关联任务的视图注入主会话和每个子代理。agent 只能通过一个命令 `taskstate` 向状态文件追加内容，以此改变注入的内容。评审子代理读取状态和改动，为每条预期追加一条结论。另有三个钩子在一轮对话、一个子代理或一个会话结束时提醒 agent-whisker 的后台服务，这样正在运行的服务会在下一个周期（每 2 秒一次）收集会话刚写下的内容，而不是最多等上一分钟。还有一个钩子在会话开始时和 `Explore` 子代理启动时运行 `agent-whisker hook claude`：这个目录里记录过以前的会话时，它在 agent 面前放一行提示，给出列出这些会话的调用；每次提交提示词时，以前的会话在同一个条目里含有提示词中两个罕见的词时，它再加一行，给出找到它们的搜索调用，除非 Claude Code 启动时的环境里有 `AGENT_WHISKER_PROMPT_POINTER=off`。技能里还提到了 [`agent-whisker sessions wait`](../cli/README.zh-CN.md#等待另一个会话)：agent 在后台运行它，另一个会话有新条目或不再变化时就会被唤醒。

## 组成部分

- `bin/taskstate`：唯一的写入者，一个 JavaScript 程序，旁边带两个模块：`bin/task-dirs.mjs`（判断任务在哪些目录算“附近”）和 `bin/windows-launch.mjs`（在 Windows 上启动命令）（Node 22 或更高版本，无依赖，无需构建）。插件启用期间，Claude Code 会把插件的 `bin/` 加进 Bash 工具的 PATH。
- `playbooks/taskstate.md` 是可选的 pstack 剧本。复制到 `~/.agents/playbooks/taskstate.md`，更新 pstack 后用它自带的 `check-playbooks.mjs` 校验。它把功能、修复、重构和性能检查关联到同一个任务。
- `hooks/hooks.json`：SessionStart、UserPromptSubmit 和 SubagentStart 调用 `taskstate hook …` 注入视图。未关联任务的主会话在启动或收到提示时，会自动接管唯一符合条件的任务：任务仍开启、未暂停、最近 7 天有过条目，且在附近做过或被明确指定交接。有多个候选时不会自动关联，只有 SessionStart 会列出最多三个供选择。只考虑最近七天在同一目录、上级或下级目录的活动。自动关联不会跨 Git 工作树。家目录和根目录只匹配自身，在公共父目录执行一次检查不会把任务带进其他子项目。任务有变化或收到压缩信号时立即恢复视图；否则每到第 20 个没有变化的提示就再显示一次。子代理不会自动接管。Bash 上的一个 PreToolUse 钩子只在命令运行 `taskstate` 时启动，它在命令前加上 `export AGENT_WHISKER_TASK_AGENT=…`，这样每个条目都会记下是主会话写的，还是哪个子代理写的。这些钩子从不写 `state.jsonl`，总是以 0 退出；没有要说的、出了任何错误或者缺少 `node` 时，什么也不打印。Stop、SubagentStop 和 SessionEnd 在后台（`"async": true`）运行 `agent-whisker nudge >/dev/null 2>&1; exit 0`：它设置 `<home>/run/nudge` 的修改时间，不打开任何东西。Claude Code 不等它结束；它不会阻塞，什么也不打印，并以 0 退出，即使没有安装 `agent-whisker` 或数据目录尚未初始化也是如此。SessionStart 还会运行 `agent-whisker hook claude`（超时 5 秒），它最多打印一行指引，出了任何问题都不打印；它读取存储，只写每次打开存储都会写的内容，从不写留存的会话、存储的 blob 或索引。`agent-whisker` 不在 PATH 上，或者数据目录尚未初始化时，这个处理器改为给出一条提示，形式是 `systemMessage`，人能看到，模型看不到。SubagentStart 在第二个处理器组里用 matcher `^Explore$` 运行 `command -v agent-whisker >/dev/null 2>&1 && agent-whisker hook claude 2>/dev/null; exit 0`：在那里，这行提示也把主会话计算在内，并提到 `mcp__agent-whisker__session_search`。UserPromptSubmit 也在任务状态处理器旁边运行 `agent-whisker hook claude`，除非 `AGENT_WHISKER_PROMPT_POINTER` 是 `off`（不分大小写，忽略前后的空白）：它的 shell 命令行在 `node` 启动之前检查这个变量，所以关掉时只花一个 shell 的开销。它跳过可识别的程序消息、压缩后的续接消息，以及超过 800 个 UTF-8 字节的提示。它在提示的前 400 字节中去除标记和外层消息的标识符，从正文提取主题词。中文按结巴的词性排除虚词（代词、副词、连词、助词、介词、数量词、习用语、时间词和方位词），所以被词典标为副词的词（如 同步）不参与配对；其他文字的常见词由停用词和会话计数排除。以前的某个主会话必须在同一条目里同时含有一个罕见主题词（最多覆盖 5% 的主会话，阈值最低为一个）和另一个具体词（最多覆盖 20%，阈值最低为两个）。提示行给出这两个词、会话数、最近的匹配日期和 `mcp__agent-whisker__session_search` 调用，调用还可带上提示中的其他罕见主题词。同一对词在一个会话里只说一次，一个会话最多得到三行这样的提示，本身就指向以前工作的提示词（“last time”、“上次”、“之前说的”）另有三行，免得长会话到那时已经用完；说过的词对记在 `<home>/run/hook/` 下这个会话自己的一个小文件里，一周后删除。以 `/` 开头的提示词、在时间预算内还没决定的钩子（从进程启动起 1000 毫秒，或者 `AGENT_WHISKER_PROMPT_POINTER` 给出的 50 到 5000 之间的整数毫秒），以及会话开始那一行什么也不说的所有情况，都什么也得不到，也没有提示。
- `.codex-plugin/plugin.json` 和 `hooks/codex.json`：同一个目录作为 Codex 插件，名称和版本相同。Codex 读取它自己的清单，清单指向 `hooks/codex.json`，所以 Codex 从不运行 `hooks.json`：会话开始时的文字（`agent-whisker hook codex`）、任务视图、在运行 `taskstate` 的 shell 调用里记下写入者（`taskstate hook pre-bash codex`），以及提醒。它的命令从 PATH 运行 `taskstate` 和 `agent-whisker`。`agent-whisker` 不在 PATH 上，或者数据目录尚未初始化时，会话开始的处理器改为给出和 Claude Code 里相同的提示，形式是 `systemMessage`，Codex 把它作为警告显示给你，模型收不到。Codex 只有在你信任这些钩子之后才运行它们，插件每次更新后都会再问一次。在 Windows 上，Codex 改为运行每个处理器的 `commandWindows`，即一行 `cmd.exe /d /c` 命令；这些命令没有处理命令缺失的分支，所以 PATH 上没有 `agent-whisker` 时，会话开始的处理器在那里不给提示，只是不出声。
- `agents/review.md`：`agent-whisker:review` 子代理（[评审](#评审)）；`review-perspectives.md` 是它的问题清单。
- `agents/recall.md` 让 `agent-whisker:recall` 先用一个 `query` 搜索，需要时再打开上下文，返回原文和出处。它在 `haiku` 上运行，只能使用 `ToolSearch` 和 agent-whisker 的 MCP 工具（`mcp__agent-whisker__*`、`mcp__plugin_agent-whisker_agent-whisker__*`）；明确禁用 `Write`、`Edit`、`NotebookEdit` 和 `Bash`。
- `skills/task-state/SKILL.md`：`agent-whisker:task-state` 技能，用于用户明确要求的任务记录。

插件不带 MCP 服务条目。agent-whisker 的 MCP 服务由 `agent-whisker install`（或 `claude mcp add`，见 [MCP 指南](../mcp/README.zh-CN.md#手动注册)）用启动脚本的绝对路径注册。插件服务的命令和参数与更高一层已注册的服务完全相同时，Claude Code 只连接一次，并丢弃插件的那一份。但插件无法知道那个路径，而任何别的写法的条目（例如 `agent-whisker mcp`）都会与已注册的那个并列加载。那样一来，一个会话里的每个工具都会出现两次，分别在 `mcp__agent-whisker__…` 和 `mcp__plugin_agent-whisker_agent-whisker__…` 下。这是在 Claude Code 2.1.332 上用 `claude mcp list` 观察到的（见 [CLI 指南](../cli/README.zh-CN.md#安装与诊断)）。

`agent-whisker install --apply claude-plugin` 从它所运行的检出目录安装这个插件，`agent-whisker install --apply codex-plugin` 把同一个目录交给 Codex。

## 命令

用户明确要求记录任务时，`taskstate open "goal" --expect "first" --expect "second"` 会输出一个任务编号和两个核心预期编号，例如 `T1 E1 E2`。空白预期会使整次操作取消，同一次调用中的重复预期只记一次。省略 `--expect` 时仍然只输出任务编号。继续相同工作时沿用原任务。

    taskstate open "<goal>" [--expect "<outcome>"]...    new task and requested outcomes
    taskstate expect "<text>" [--core]           expectation (E…); --core = an effect the user asked for
    taskstate run --for <E> [--expect-fail] [--target <path>]... -- <command...>     run (R…)
    taskstate claim "<text>" [--for <E>]         claim (C…); never evidence
    taskstate withdraw <E> --reason "<text>" [--by <E'>]   the user dropped or replaced an expectation
    taskstate attach <T> | close <T>             close appends an entry (X…); nothing is deleted
    taskstate park <T> | unpark <T> | hold [<T>]
    taskstate show [<T>] | log [<T>] | facts [<T>]
    taskstate list | where                       every task and its state; where the state is kept
    taskstate conclude <E> met|not-met|not-verified --basis <id,...> [--not-covered "<text>"]   (V…)
    taskstate gap "<text>" [--check "<proposed command>"]                                    (G…)

用户在任务中途放弃或替换一条预期时，用 `taskstate withdraw <E> --reason "<text>"` 记下来：`--reason` 引用用户的原话，有替代的预期时用 `--by <E'>` 指明；声明做不到这一点，因为评审从不把声明当作证据。撤回的预期不再等待结论。写入者的环境设置了 `AGENT_WHISKER_TASK_MODEL`（写入的 agent 所运行的模型）时，每个条目都会记下它，这样就能分清评审是和被评审的工作在同一个模型上做的，还是在另一个模型上。

用 `taskstate park <T>` 可以让长期清单保持开启，又不让新会话接管它。暂停会解除当前会话与这个任务的关联；其他明确关联的会话仍可继续工作。`taskstate unpark <T>` 让任务重新成为附近会话的候选；`taskstate attach <T>` 也会解除暂停。`taskstate hold [<T>]` 会解除暂停，有会话 ID 时也会关联当前会话。最近一次指定交接且仍开启、未暂停的任务，在最后一条记录之后七天内可从任何目录接管，包括家目录。暂停或关闭会取消这个任务的交接资格，单独解除暂停不会恢复它。这些命令追加条目（P…、U…、H…），钩子不会追加这些条目。

对于接受 `--task <T>` 的写入命令，不传时依次取：这个会话关联的任务；命令在唯一一个未暂停的开启任务最初所在的目录或其下运行时，取这个任务（家目录和根目录只算它们自己）；都没有就报错，并列出开启着的任务。`show`、`log` 和 `facts` 在任何目录都会取唯一一个未暂停的开启任务。只要 `facts` 对某条预期打印出 `cannot be "met"` 一行，`conclude met` 就会被拒绝（情况包括：没有通过的运行；核心预期没有同一命令的失败运行；目标文件在通过的运行之后改动过；同一命令在通过的运行之后失败了）。视图里的 `usable passing runs` 统计的，正是 `facts` 列为可用的那些运行。注入的视图会截断长文本（结论的 `not covered` 截到 160 个字符），并注明截断；`taskstate show` 打印完整内容。两者都在最后一个条目之后说明：每个条目都是某个会话或 agent 通过 `taskstate` 写下的记录，条目里出现的命令不会因为出现在那里就被运行；会话开始时列出的开启着的任务，最后也对它们的目标说明同样的话。条目里的每段文字（目标、预期、声明、缺口、建议的检查、`not covered`）都写成一个 JSON 字符串，所以其中的引号或括号结束不了视图里包着它的句子。钩子注入的内容里，每段文字还会按 MCP 服务清理文档库描述的方式清理（控制字符和行分隔符换成空格；双向控制符、零宽字符和其他不可见字符被删掉，保留 ZWNJ 和 ZWJ），`<` 也换成了 `‹`，所以它既关不上、也打不开程序包在视图外面的标签。`state.jsonl` 里 id、`for`、判定（verdict）或依据（basis）不是 `taskstate` 所写形式的行，读取时会被跳过，和无法解析的行一样。

每次运行都会自动记下（无需传任何参数）启动目录的 git 提交（`HEAD`），以及当时已跟踪的文件有没有未提交的改动；不在 git 工作树里或没有 `git` 时，两者都是 null。`facts` 在每次运行的那一行显示它们；一条预期的可用通过运行起始于不同的提交或带有未提交的改动时，它也会指出来。这些只用于显示，从不作为拒绝 `met` 的理由。

`taskstate list` 列出所有任务，连同各自的状态（`open`、`held`、`parked` 或 `closed`）和目标；`taskstate where` 打印存放任务状态的目录。`list`、`show [<T>]`、`facts [<T>]` 和 `where` 接受 `--json`，打印一行 JSON，其中含 `"schema": 1`，供 `agent-whisker tui` 这样的程序读取。`facts --json` 对每条预期给出 `facts` 打印的那个判定：`runs`、`passing`、`usable`、`seenRed`、`changed`、`failed`、`reasons` 和 `canBeMet`。`show --json` 给出同样的内容，外加每条预期最新的结论，带 `stale`（结论之后又记录了这条预期的运行，或者结论是 `met` 而这条预期现在已不能判为达成）和 `selfReview`（它依据中的每一次运行都由写结论者本身记录，即同一会话、同一 Agent，没有其他写入者的运行作为支撑）。`list --json` 给每条预期标出 `void`：它最新的通过运行已不算数、也没有别的运行算数时为 `changed` 或 `failed`，否则为 `null`。不带 `--json` 时，这些命令打印的内容不变。

`taskstate show [--json] --session <id>` 供会话之外的程序使用：它打印 `show <T>` 对下面这个任务所打印的内容，即该会话的会话文件所附着的未关闭任务，否则是该会话最后写入的那条条目所属的任务；会话没有任务、`<id>` 不是安全的 id、或同时给出任务 id 或 `--task` 时退出码为 1。它不写入任何内容，忽略运行它的 shell 自己的会话，也绝不退回到“唯一的未关闭任务”。只有 `show` 接受 `--session`。

## 评审

评审在一轮改动合并之后运行一次（一轮就是记在同一个任务下的改动），而不是每个 pull request 或每次提交都运行。启动 `agent-whisker:review` 的 agent 交给它任务 id 和已合并的范围，并且在另一个模型上启动它，而不是完成工作的那个模型，因为模型评审自己的工作时往往会认同它。代理文件没有设置 `model`：作为子代理启动时，评审在 `CLAUDE_CODE_SUBAGENT_MODEL` 指定的模型或调用方的模型上运行，`CLAUDE_CODE_SUBAGENT_MODEL_FORCE` 和 mod 可以覆盖它（[选择模型](https://code.claude.com/docs/en/sub-agents#choose-a-model)），所以同一个程序里的评审只算同一模型系列的第二遍阅读。算数的评审要通过另一个程序、在另一个模型系列上运行：在 Claude Code 里用 `codex exec`，在 Codex、Antigravity 或 pi 里用 `claude -p`；启动时去掉父会话的 `AGENT_WHISKER_TASK_SESSION` 和 `AGENT_WHISKER_TASK_AGENT`，也不加 `--ephemeral` 或 `--no-session`，这样它的会话会被记录下来，`agent-whisker sessions wait` 也能跟上它。评审的回答最后会写明它运行在哪个模型上。

评审写入结论和缺口；它也可以把某条预期已记录过的命令原样再运行一次并记录下来，这样它亲眼看到的结果就成了一个可以作为依据引用的条目。它先读这条命令，只有在命令检查的是仓库的状态时才再运行；从网络获取或经管道接收内容、删除、推送、发布、安装，或者改动检出目录以外任何东西的命令，它不运行，并在一个缺口里说明原因。它自己不写任何文件；这类命令创建的文件属于命令本身。已记录的命令如果再也无法运行，就记为一个缺口。这些都不由 `taskstate` 强制执行。

## 状态

`$AGENT_WHISKER_TASK_HOME`（须是绝对路径），默认 `~/.local/state/agent-whisker-task/`（相对路径的值会被忽略，`taskstate` 命令会在 stderr 上说明一次）：`state.jsonl`（只追加，每行一个 JSON 对象）、`runs/<R>.log`（每次运行的输出，权限 0600）、`sessions/<session-id>.json`（所关联的任务、是否自动接管、最后显示的条目，以及此后的提示次数）。SessionStart 钩子把 `export AGENT_WHISKER_TASK_SESSION=<session_id>` 追加到 `$CLAUDE_ENV_FILE`，让之后的 Bash 命令知道当前会话；其他程序的会话开始不写这个文件，即使它继承了这个变量。在其他程序里，`taskstate` 在这个变量之后读取程序自己放进 shell 的 id：`CODEX_SESSION_ID`、`PI_SESSION_ID`、`ANTIGRAVITY_CONVERSATION_ID` 或 `DSH_SESSION_ID`。所以从另一个程序的 shell 里启动的程序（例如在 Claude Code 里运行的 `codex exec`）会继承那个 shell 的 `AGENT_WHISKER_TASK_SESSION`：它的 `taskstate` 命令看到的是父会话所关联的任务，写下的条目也记在父会话名下；它自己的钩子注入的，则是它自己那个会话的视图。无论哪种情况，`--task <T>` 都能指明任务。每个条目的 `session` 和 `agent` 说明是谁写的；视图用各程序给会话的 id 列出写过这个任务的会话。状态位于插件之外，也位于 agent-whisker 数据目录之外，所以卸载插件不会删除它，它也不属于存储的磁盘格式。

## 安装与移除（在 shell 中）

这是一个 Claude Code 插件，不打算在 Antigravity 里加载：Antigravity 的插件目录结构不同，钩子的协议也不同（事件不同、输入用 camelCase、输出格式不同），`agy plugin validate` 也报告这个目录不能原样在那里加载。Antigravity 有它自己的插件 [`packages/antigravity-plugin`](../antigravity-plugin/README.zh-CN.md)。

从本仓库的检出目录，或从 GitHub 仓库（`Tomatamatom1/agent-whisker`）：

    claude plugin marketplace add /path/to/agent-whisker
    claude plugin install agent-whisker@agent-whisker
    claude plugin uninstall agent-whisker@agent-whisker
    claude plugin marketplace remove agent-whisker

插件市场的清单是仓库根目录下的 `.claude-plugin/marketplace.json`。从本地检出目录添加时，插件直接从这个目录加载：改动在下一次会话开始时或运行 `/reload-plugins` 之后生效。

## 已知限制

- `AGENT_WHISKER_TASK_SESSION` 能否传到子代理的 Bash 命令，没有文档说明；所以子代理的视图要求写入时带上 `--task <T>`。两者都没有时，在唯一一个未暂停的开启任务的目录里运行的写入会退回到这个任务。
- 任务状态钩子需要 Claude Code 启动时的 PATH 里有 22 或更高版本的 `node`（`agent-whisker doctor` 在 `hook-node` 一行检查登录 shell 里的），提醒钩子和指引钩子需要 `agent-whisker`；没有时它们什么也不做，只有指引钩子会在会话开始时给出提示。指引钩子在每次会话开始时启动一个进程，约 150 ms，在记录了数千个会话的目录里更久。`claude -p` 结束时会杀掉仍在运行的异步钩子；因此丢失的提醒，会让新内容等到后台服务的空闲轮次再收集。
- 权限规则看到的是改写后的命令，即 `export AGENT_WHISKER_TASK_AGENT=…` 加上原来的命令。这一行会不会让原本无需批准的调用变成需要批准，只有在真实会话里才看得出来。钩子有意不返回权限决定，交由这些规则决定。在自动模式下，按 Claude Code 的[钩子参考](https://code.claude.com/docs/en/hooks#pretooluse-updatedinput-in-auto-mode)，在直连 Anthropic API 的交互式终端和 VS Code 会话中，除了它列出的情况，插件的命令钩子可以修改 Bash 调用而不会被拒绝；被拒绝时，Claude 可以再次发送改写后的命令，钩子会原样放行。每个运行 `taskstate` 的 Bash 调用，钩子启动一个进程（约 30 ms），其他调用不启动，但 Claude Code 无法拆分成子命令的命令除外。通过路径调用、在脚本里调用或从 Monitor 工具调用的 `taskstate`，记录为 `agent: null`，而且这样的命令可以自己设置 `AGENT_WHISKER_TASK_AGENT`、`AGENT_WHISKER_TASK_MODEL`、`ANTIGRAVITY_SOURCE_METADATA` 或 `taskstate` 读取的会话变量：钩子只能拒绝它看得到的、以 shell 或 PowerShell 设置变量的方式（`NAME=`、`=` 前带引号的名字、`export`、`declare`、`read`、`printf -v`、`env`、`$env:` 等）设置了其中某个变量的命令。这能让诚实的调用保持诚实，但不是一道边界：能写状态目录的 shell 可以自己往 `state.jsonl` 里追加任何条目。
- 子代理与它所在的会话共用会话 id，所以只看 `session` 分不清是主会话写的还是子代理写的；`agent` 能分清，只要它是已知的。
- `taskstate run` 包裹一个命令，所以权限规则看到的是 `taskstate run`，而不是其中的命令。
- 视图每次显示时，都会为每次通过的运行的目标文件计算哈希，所以目标文件很大时会拖慢钩子，而钩子只有 5 秒。
- 每次运行在执行命令之前都会启动一次 `git status`：在约有 400 个已跟踪文件的仓库里，每次运行多花约 20 ms，在仓库之外约 8 ms（在 macOS 上测得），大仓库里更多；git 在 5 秒内没有应答，或者版本低于 2.17 时，两个字段都留为 null。
- `commit` 和 `dirty` 描述的是 `taskstate run` 启动时所在目录的工作树：改变了目录、或者测试的是这个工作树之外代码的命令，运行的是记录里没有指明的代码；未跟踪的文件（例如还没 add 的新测试）不算未提交的改动。要把一次运行和某个文件的内容绑定，用 `--target`。
- 任何会话都可以写结论，任何写入者都可以记录任何命令的运行：评审运行和写下的内容是一种指示，而不是一项检查。
- 插件既不设置也看不到评审运行在哪个模型上；评审回答最后一行所依赖的“插件子代理的系统提示会写明它的模型”这一点，没有文档说明。
- 注入的视图随预期、结论和缺口的数量增长，最多到 6,000 个字符处截断。
- 一个会话同一时间只关联一个任务。插件在 Claude Code 里加载，也通过它自己的清单在 Codex 里加载；pi、Antigravity 和 dsh 通过各自的一套组件得到同样的 `taskstate`、技能和评审文件。
- 有文件访问权限的 agent 仍然可以修改插件目录或状态目录；这里没有任何机制阻止。把两者放在工作目录之外，再加上拒绝规则，是仅有的保护。
- 通过 Bash 工具运行的长时间检查，受该工具超时时间的限制。
- 缺口和预期没有“已解决”状态；视图会列出这个任务的全部缺口和预期。
- 目标是文件；目录或不存在的路径记录为 null 哈希。
- 锁超过 10 秒且持有进程已退出（或是旧版的空锁）时才会被回收。进程仍存活时，其他写入者最多等待 15 秒。

## 测试

    node --test tests/claude-plugin/taskstate.test.ts

测试把 `bin/taskstate` 作为子进程运行，每个测试都有自己的临时 `AGENT_WHISKER_TASK_HOME`。提醒钩子和指引钩子的测试运行钩子命令时，PATH 上的 `agent-whisker` 会启动本检出目录的 CLI，数据目录是临时目录里一个虚构的数据目录。这个命令本身在 `tests/cli/hook-start.test.ts` 里测试。
