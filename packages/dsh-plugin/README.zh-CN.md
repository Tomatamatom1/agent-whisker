# @agent-whisker/dsh-plugin

任务钩子默认关闭。下文中的任务视图、自动关联和写入者标记只在启动宿主时设置了 `AGENT_WHISKER_TASK_STATE=on` 才会生效。手动命令仍可用。

[English](README.md) · 简体中文

DeepSeek Harness（dsh）插件：一个普通的 JavaScript 文件 `index.js`，由 dsh 从它主目录补丁层里的一行加载，在 dsh 自己的进程里运行。dsh 的模型本来就能看到 MCP 服务器的完整说明，所以插件只补上说明里说不了的东西：会话所在目录里记录过的早先会话、所挂接任务的视图、每条任务记录的写入者，以及一轮结束时提醒后台服务。它不携带 MCP 服务器：安装程序在同一个文件里把服务器注册为单独的一个条目。

## 组成部分

- **根会话的两段运行时上下文**。dsh 把它们放在模型上下文里对话之后，只有其中一段变了才重新发送：一段是 `agent-whisker hook dsh` 给出的开场提示（这个目录及其下各目录里记录过多少个早先的主会话、最近的日期，以及列出这些会话的 `mcp__agent-whisker__session_search` 调用，调用里写明目录）；另一段是 `taskstate hook session-start dsh` 给出的所挂接任务的视图，在每个接收新提示的步骤之前检查（`taskstate hook prompt dsh`），每轮结束时也会检查。尚未关联任务的根会话会接管唯一的候选：任务未暂停，七天内有过条目，且在附近做过，或已用 `taskstate hold <T>` 指定交接；后者甚至可以从家目录接管。有多个候选时，启动时会列出它们；每当代理进入空闲，空闲刷新都会重新评估 `session-start` 候选，所以会话中途也可能列出。记录和关联都没有变化时，每步会复用缓存的上下文，不启动钩子。任务变化时刷新；任务关闭或暂停后，若没有替代内容，就清除过时的视图或候选。`taskstate park <T>` 会将任务排除在自动交接之外。子代理只收到已关联任务的视图。两段上下文都不会被当作含有 `{{…}}` 变量来解析。
- **每次 shell 调用里的两个变量**：`DSH_AGENT_WHISKER_TASK_SESSION` 是根会话的 id，`DSH_AGENT_WHISKER_TASK_AGENT` 是 `main` 或子代理的 `<id>/<provider>`。`taskstate` 把记录记在这个会话名下，并写明这个写入者。提到 `taskstate`，并且设置其中任何一个、设置 `AGENT_WHISKER_TASK_AGENT`、`AGENT_WHISKER_TASK_MODEL`（由启动 dsh 的命令设置）、`ANTIGRAVITY_SOURCE_METADATA`，或者设置 `taskstate` 在它们之前读取的会话变量（`AGENT_WHISKER_TASK_SESSION`、`CODEX_SESSION_ID`、`PI_SESSION_ID`、`ANTIGRAVITY_CONVERSATION_ID`）的 `bash` 或 `pwsh` 命令会被拒绝，无论它用的是 shell 或 PowerShell 设置变量的哪种方式（`NAME=`、`=` 前带引号的名字、`export`、`declare`、`read`、`printf -v`、`env`、`$env:`、`Set-Item env:` 等）；只是提到它们的命令照常运行，不提 `taskstate` 的命令也照常运行，例如设置 `AGENT_WHISKER_TASK_MODEL` 来嵌套启动另一个程序的命令。这能让诚实的调用保持诚实，但不是一道边界：能写任务状态目录的 shell 可以自己往里追加任何条目。
- **提醒后台服务**：任何代理的一轮结束时、根会话结束时，在后台运行 `agent-whisker nudge`，让服务在下一次运行时收集新的会话内容。
- **加载记录**：`$DSH_HOME/agent-whisker-plugin.json`，内容是 `{"at": <time>, "dsh": <version>, "session": <id>}`，每个根会话开始时整个重写，这样 `agent-whisker doctor` 能判断 dsh 更新之后是否还在加载这个插件。

插件按它那一行在 `config` 里给出的路径启动 `agent-whisker` 和 `taskstate`，这两个路径由安装程序写入（`~/.local/bin` 里的启动脚本），因为从访达启动的 dsh，`PATH` 上没有 `~/.local/bin`；没有这两个路径时，插件在那个 `PATH` 上按名字查找。每个命令各自用自己的 Node 运行。插件本身运行在 dsh 的 Node 上（24 或 26），只导入 Node 自带的模块。每个命令运行超过 5 秒就会被终止，它的回答被丢弃；命令找不到、命令失败、dsh 的某个服务不存在或形状变了、事件缺少字段，都只会让对应的那部分不出声，其他部分不受影响。它的 `package.json` 不声明 dsh 的 peer 依赖，也不声明 `engines.dsh`，所以 dsh 在任何版本都会接纳它；`checked.json` 列出检查过它的 dsh 版本。测试：`tests/dsh-plugin/plugin.test.ts` 在虚构的 dsh 上下文和虚构的命令上运行；`tests/dsh-plugin/commands.test.ts` 用这个检出目录里的 CLI 和 `taskstate` 运行。

插件不在 dsh 的沙箱里授予任何权限。它启动的命令不是模型的命令：它们在 dsh 自己的进程树里运行，不受沙箱限制，在任务状态目录 `~/.local/state/agent-whisker-task` 里只写 `sessions/<root session id>.json`，其中记录根会话关联的任务和视图刷新标记。模型运行的 `taskstate` 写操作和其他 shell 命令一样要经过沙箱，所以在 `workspace-write` 下，第一次写会在 `~/.local/state/agent-whisker-task/state.lock` 上以 `EPERM` 失败；你批准模型用更高权限运行它的请求之后、会话本来就是完全访问时，或者做了[下文](#可写的任务状态目录)那个可选步骤之后，写操作才会通过。

## 安装与移除

```sh
agent-whisker install --apply dsh-plugin
agent-whisker doctor
agent-whisker install --remove dsh-plugin
```

这个步骤也包含在 `--apply all` 里。它把这一行写进 `$DSH_HOME/cordis.patch.yml`（默认是 `~/.dsh/cordis.patch.yml`，每个 profile 都读取的那一层），作为服务器条目旁边的第二项：

```yaml
    - id: agent-whisker-plugin
      name: "/path/to/agent-whisker/packages/dsh-plugin/index.js"
      config:
        launcher: "/Users/you/.local/bin/agent-whisker"
        taskstate: "/Users/you/.local/bin/taskstate"
```

文件不存在时，它写入这个文件，里面有服务器的条目和这一行；文件恰好是安装程序写的内容（只有条目，或者还有一行属于别的检出目录或启动脚本）时，它整个重写。你自己的文件，或者是符号链接的文件，从不改动：这个步骤会把这一行作为一行文本给出，让你加进去，或者用它替换那一行写着别的文件或没有路径的插件条目。`--remove dsh-plugin` 从安装程序自己写的文件里去掉这一行，保留服务器的条目；别的文件则给出要删的那一行。这一行在的时候，`rules-dsh` 不写[规则块](../mcp/README.zh-CN.md#规则块)，并把 `~/.dsh/AGENTS.md` 里已有的规则块报告为第二份副本（`agent-whisker install --remove rules-dsh`）。

dsh 在启动时读取插件：做完这个步骤要重启它。`doctor` 的 `dsh-plugin` 一行说明：主目录那一层里有没有这一行（profile 自己的补丁文件关不掉它，因为 dsh 先应用那一层；主目录那一层里后面的补丁可以）；它写的是不是这个检出目录里的文件；两个路径是不是可执行文件；dsh 的版本是不是 `checked.json` 里的某一个；agent-whisker 收集到的最新一个 dsh 会话有没有写加载记录（没有写时说“dsh sessions since … ran without the plugin”）。文字有没有到达模型，它判断不了。

**更新 agent-whisker 之后**：那一行不需要动，它加载的就是这个检出目录里的文件；重启 dsh 即可。任务状态技能是一份副本：`agent-whisker install --apply dsh-skill` 用这个检出目录里的版本覆盖它，写入 `$DSH_HOME/skills/task-state`，`SKILL.md`、`agents/review.md` 和 `review-perspectives.md` 都取自 Claude Code 插件。本包里的 `skills/task-state/SKILL.md` 由测试保证与其他宿主的副本逐字节相同，并不是安装程序复制的那份；它指向的 `agents/review.md` 在安装后的目录里才存在，本包里没有。

## 可写的任务状态目录

可选，手动添加。dsh 自己的设置是它 `sandbox-policy` 那一行的 `additionalWritableRoots`：`workspace-write` 下的会话不用批准就可以写入的目录。安装程序不会为它写任何东西，因为写错的一行会让每个在沙箱里运行的命令都失败：

- 补丁会替换那一行的整个配置，所以这一行要把那个 profile 原有的内容重新写全。它应该放在某个 profile 自己的补丁文件里，而不是主目录那一层：主目录那一层每个 profile 都读取，而各个 profile 的这一行并不相同，headless 的那一行还带着它 `--add-dir` 给出的目录，`sdk-minimal` 则以完全访问运行。
- 那个目录必须已经存在，并且要用它的物理路径。目录不存在、是符号链接，或者路径经过符号链接，都会让每个在沙箱里运行的命令以 `SANDBOX_INVALID_ROOT` 失败。

对于由 dsh 的基础 bundle 构成的 profile（`web`、桌面应用的 `desktop`，以及你从它们做出的 profile），先创建目录、读出它的物理路径，再把这一行加进 `$DSH_HOME/profiles/<profile>/cordis.patch.yml`：

```sh
mkdir -p ~/.local/state/agent-whisker-task
cd ~/.local/state/agent-whisker-task && pwd -P
```

```yaml
- id: sandbox-policy
  config:
    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'
    workspaceRoot: !!js process.cwd()
    additionalWritableRoots: ['/Users/you/.local/state/agent-whisker-task']
```

把 `pwd -P` 打印出的路径放进列表，然后重启 dsh。要撤销，就删掉这五行并重启 dsh。对于 `headless`，改为在命令行上给出这个目录：`dsh --profile headless --add-dir /Users/you/.local/state/agent-whisker-task …`。
