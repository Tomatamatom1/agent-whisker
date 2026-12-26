# @agent-whisker/pi-extension

任务钩子默认关闭。下文中的任务视图、自动关联和写入者标记只在启动宿主时设置了 `AGENT_WHISKER_TASK_STATE=on` 才会生效。手动命令仍可用。

[English](README.md) · 简体中文

在 pi 允许的范围内，pi 扩展给 pi 会话提供 Claude Code 插件给 Claude Code 会话提供的东西：会话开始时告诉模型 agent-whisker 里有什么、什么时候调用它；让模型看到已关联任务的视图；在 `taskstate` 调用里记下是谁写的；包里还带着 `task-state` 技能；模型还可以要求在另一个会话有进展时被唤醒。它也提供 `/agent-whisker` 命令，并提醒可选的索引服务。它做的每件事都通过启动 `agent-whisker` 启动脚本和 `taskstate` 命令完成，此外什么也不导入，所以 pi 用什么 Node，它就在什么 Node 上运行（pi 1.6.1 需要 22.19 或更高版本）；这两个命令各自在安装它时所用的 Node 上运行。请先安装 agent-whisker：扩展要求 pi 启动时的 PATH 里有 `agent-whisker`；pi 在终端或 Herdr 窗格里启动时，这就是你登录 shell 的 PATH。任务状态还要求同一个 PATH 里有 `taskstate`，即 Claude Code 插件的命令（`packages/claude-plugin/bin/taskstate`）；`agent-whisker install --apply wrapper` 会把它写进 `~/.local/bin`，放在启动脚本旁边。

## 安装

有检出目录时，`agent-whisker install --apply pi-package` 运行 `pi install <checkout>/packages/pi-extension`。没有检出目录时：

    pi install git:github.com/Tomatamatom1/agent-whisker
    pi install npm:agent-whisker

从 Git 安装会克隆整个仓库，仓库根目录的 `package.json` 指向这个扩展和它的技能。npm 上的 `agent-whisker` 是把整个工具打成的一个包，它的清单也同样指向它们；从 `0.1.0` 起，这个包已发布在 npm 上。只用一种方式安装：pi 把每个来源各当作一份副本加载，有两份副本时，`/agent-whisker` 会变成 `/agent-whisker:1` 和 `/agent-whisker:2`（用 `pi remove <source>` 移除其中一份）。pi 已经从 Git 或 npm 装了这个扩展时，`agent-whisker install` 不会再加第二份；已有两份时，它的 `pi-package` 步骤会说出该移除哪一份。

## 它做什么

- `session_start` 启动 `agent-whisker hook pi` 和 `taskstate hook session-start pi`，通过 stdin 传入会话的 id 和目录，不等它们结束。随后运行 `agent-whisker nudge --json`：它不打开存储，只检查数据目录的布局，并提醒后台服务。这项检查最多等待 5 秒，每个扩展实例最多警告一次。
- 每次运行开始前（`before_agent_start`），扩展把 `agent-whisker hook pi` 的输出放进系统提示的 `agent_whisker` 段落，把 `taskstate` 给出的任务视图放进 `agent_whisker_task` 段落：已关联任务的会话得到该任务的视图。未关联任务的主会话会自动接管唯一的候选：任务未暂停，最近七天有过条目，且在附近做过，或已用 `taskstate hold <T>` 指定交接。家目录和文件系统根目录通常只匹配自身，但指定交接后也可以从那里接管。有多个候选时只列出选项，不自动关联；`taskstate park <T>` 会将任务排除。段落文字有变化时 pi 才会重新发送，压缩上下文时也会保留。每次运行都会等在它之前启动的命令，每个命令从启动算最多 5 秒；`agent-whisker hook pi` 没有输出、失败或超时，就不加这个段落。
- 每轮结束时（`agent_settled`），`taskstate hook session-start pi` 在后台刷新 `agent_whisker_task`。下次提问前，pi 会等现有读取完成，再检查任务日志和会话绑定。空闲期间发生变化会触发刷新，文件未变时无需再启动进程。读取时遇到并发写入，会在剩余时间内最多补读一次。结束关联且没有替代视图时移除这个段落。`taskstate` 缺失、失败或超时时保留上次视图。
- 命令里含有 `taskstate` 这个词的 bash 调用执行前（`tool_call`），扩展运行 `taskstate hook pre-bash pi`，最多等 5 秒，并按它的回答处理：在命令前面写明是谁写的（一行 `export AGENT_WHISKER_TASK_AGENT='main'`），或者拒绝设置这个变量、`AGENT_WHISKER_TASK_MODEL`、`ANTIGRAVITY_SOURCE_METADATA` 或 `taskstate` 读取的会话变量的命令。其他形式的改写一律不用。其他调用一概不动；出错时命令保持原样。
- 技能 `task-state`（`skills/task-state/SKILL.md`），连同 `agents/review.md` 和 `review-perspectives.md`：它们是 Claude Code 插件里这些文件的副本，目录结构与插件相同。pi 会把技能的名称、描述和路径列给模型。
- 工具 `agent_whisker_wait` 让模型可以要求被唤醒：另一个会话有了新条目时（`session`），它在若干秒内没有变化时（`session` 和 `quiet`），或者会话所在目录里开始了一个新会话时（`new`，只看某个程序的会话时再加 `harness`），期限为 `timeout` 秒（默认 600，最多 7,200）。它启动 `agent-whisker sessions wait` 后立即回答。等待结束时，它输出的那一行（会话，以及读取它的 `session_read` 调用）作为一条消息交给模型：空闲的 agent 会因此开始一次运行，正在运行的 agent 会在下一次请求模型之前收到它。同一时间只有一个等待：再次调用会替换它，`stop: true` 结束它，会话被替换时也会结束它，每次都先发信号让它结束，5 秒后仍未结束就强行终止；会话结束时，所有等待立即被终止；超过 `timeout` 30 秒仍未结束的子进程同样会被终止。pi 在每次请求模型时都会声明这个工具（1,042 字节）；pi 本身调用它时不要求批准，工具还标为只读，供会要求批准的权限扩展参考。
- `agent_settled` 和 `session_shutdown` 启动 `agent-whisker nudge`，不等它结束。它们从不在会话里输出任何内容。
- `/agent-whisker` 在会话所在目录运行 `agent-whisker status --json`，报告数据目录、设备、项目 id 和索引里的文档数。它不显示项目名、文档标题或内容。它最多等待 10 秒。

找不到启动脚本、启动脚本没有及时应答、应答的格式扩展不认识（另一个版本，或同名的另一个程序）：这三种情况各有一条提示，说明该怎么做。找不到 `taskstate` 时不提示：扩展这时不加视图，也不改任何命令。

pi 从 `package.json` 的 `pi.extensions` 条目加载默认的工厂函数，从 `pi.skills` 加载技能。`createExtension({ launcher, taskstate, env, limits })` 让测试可以换别的命令、换一套环境变量和限制来启动扩展。扩展本身不初始化存储、不注册项目，也不维护索引。
