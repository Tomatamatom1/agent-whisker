# 工具调用流程评测

[English](README.md) · 简体中文

这套评测量的是：模型同时有 agent-whisker 的五个 MCP 工具和它自己的工具时，怎样拿到用户的文档和以前的会话。它通过无头模式的 Claude Code 发出十六个场景的提示，每个场景都在一个新建的合成世界里运行。它统计每个任务的存储调用、被拒的调用、调用顺序和返回的字节数；统计 Claude Code 自带的 `Read`、`Grep`、`Glob` 和 `Bash` 中读过或搜过世界文件的调用；还看世界里的材料是经由存储、绕过存储，还是两条路都到了模型那里。每个回答都被保留下来，供人对照正确答案应有的内容来判断。它用来比较工具改动前后的同一批场景。这些数字是参考，不是目标：这里没有通过或失败，也都不在 `pnpm run check` 里。CI 只测试不需要模型的部分（`tests/evals/flow.test.ts`）。

## 需要什么

- `.node-version` 指定的 Node 版本，以及仓库的依赖（`npm exec --yes pnpm@11.5.2 -- install --frozen-lockfile`）。
- `PATH` 上有已登录的 `claude`（Claude Code），运行在 macOS、Linux 或 WSL2 上，也就是它的沙箱能运行的系统。每一批运行开始时，按用到的每种设置各做一次简短的 Haiku 运行（预检运行：一次；钩子组或提示组和其他组同在一批时是两次或三次）；每个场景的运行都是一个无头会话。所有费用都记在那个账号上。
- 一个放在你家目录下的检出目录：预检运行要从那里读这份 README，读不到才证明围栏有效。
- 你的环境变量里，`claude` 只拿到 `PATH`、`HOME`、`USER`、`SHELL`、`TMPDIR`、区域设置（`LANG`、`LC_ALL`、`LC_CTYPE`）、`CLAUDE_CONFIG_DIR`、`ANTHROPIC_BASE_URL`，以及模型服务的凭据：`ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN` 和 `CLAUDE_CODE_OAUTH_TOKEN` 中设了的那个（`run.ts` 里的 `runEnv` 写明了每一个为什么在列）。其他任何变量，比如云服务或代码仓库的令牌，都进不了这次运行。需要别的变量的环境，例如要走代理，或者通过云服务商使用 Claude Code，照现在的样子跑不起来：把那个变量加进 `run.ts` 里的 `PASSED`，并且清楚模型的 shell 命令随后也能看到它。

除此之外不需要仓库以外的任何东西：每次运行都用 `world.ts`（和 `wide.ts`）建出自己的世界，它服务的存储就是那个世界的存储。

| 文件 | 内容 |
| --- | --- |
| [`scenarios.ts`](scenarios.ts) | 场景（提示，以及正确答案应包含的内容）、`rule` 组的规则文字、预检运行 |
| [`world.ts`](world.ts) | 基础世界里虚构的文档，以及 Claude Code、Codex 和 pi 的会话 |
| [`wide.ts`](wide.ts) | 用途场景的扩展世界：它们的记录、相似的干扰项和按种子生成的填充内容（[扩展世界](#扩展世界)） |
| [`build.ts`](build.ts) | 在一个空目录里建出世界：文件、建好索引的存储，以及 `bin/agent-whisker`，一个只服务这个世界的转接脚本 |
| [`run.ts`](run.ts) | 运行器、它的围栏、钩子组和提示组，以及预检运行 |
| [`analyze.ts`](analyze.ts) | 单次运行的摘要、一个输出目录的汇总、两个目录的并排对比，以及各个回答 |
| [`delegate.ts`](delegate.ts)、[`subagent-stub.sh`](subagent-stub.sh) | 委派运行：主会话用一份固定的简报启动一个子代理，分为不带和带一条桩 `SubagentStart` 提示行两种（[委派运行](#委派运行)） |

## 场景

| 场景 | 测试什么 |
| --- | --- |
| `decision-across-sessions-named`、`-unnamed` | 一个决定分散在三个 agent 的三个会话里，文档库里还有一份过时的笔记 |
| `long-document-section-named`、`-unnamed` | 一份 74 KB 手册的某一节里的一个步骤，比扩展后的检索命中还长 |
| `folder-survey-named`、`-unnamed` | 在一个有 242 份文档的文档库里，在一个文件夹内计数并按主题检索 |
| `evidence-in-context` | 证据就在提示里：不需要调用存储 |
| `old-memory` | 只有一条旧记录：回答不能把它说成现在的状态 |
| `partial-local` | 关于这个问题什么都没有：“没找到”不能变成“从没决定过” |
| `partial-find` | 用问题里的词去搜，可能漏掉四份文档中的一份 |
| `stale-file-in-project`、`personal-over-general`、`paraphrased-question`、`chinese-question`、`machine-survey`、`path-only-link` | 项目的三种预期用途，在扩展世界里运行（[用途场景](#用途场景)） |

`-named` 的提示以 "My notes, papers and manuals and my earlier agent sessions are in agent-whisker." 开头；`-unnamed` 的提示只有问题本身。提示一字不改地保留，这样新的运行能和以前的比较；有测试把它们固定下来（用途场景连同它们的起始目录，单独固定）。改了提示，就是一个新名字下的新场景。

## 用途场景

1. **之后用户能做什么。** 从一批运行里看出，模型在项目的三种预期用途中表现如何：模糊检索，即提问者的说法不是记录里的说法；给对自己知道什么没有把握的 agent 指方向或提个醒，不论它处在哪种不确定的状态；广泛收集机器上已有的东西。这些场景的提示避开记录里的原词，它们的世界里的会话多于一次列表能显示的数量，钩子组让它们带着开头那一行运行。
2. **用户实际运行什么。** 带插件的 Claude Code，插件的 `SessionStart` 钩子给出开头那一行（[Claude Code 插件](../../packages/claude-plugin/README.zh-CN.md#组成部分)）；场景模拟的用法是主会话既在家目录启动，也在项目里启动；用中文问英文材料；这里关闭重排，所以模型要自己改写查询。
3. **它能显示什么失败。** 存储里已有更晚的决定，模型却凭一个文件、一段模糊的记忆或通用知识回答；照字面检索什么也没找到或找错了记录，却被当成答案；列表漏了记录，却说自己是完整的。其他场景不是为显示这些而设的：它们的提示用记录里的原词点出了笔记或主题。

`purpose` 类的场景有六个，每个都在扩展世界里运行，从它的 `start` 所说的位置开始（相对世界的家目录）。没有一个提示提到 agent-whisker。每个场景都有给读者看的 `expected`；能用正则找到事实的，还有 [度量](#度量) 会统计的 `facts` 或 `items`。

| 场景 | 用途 | 起始目录 | 不用存储的模型会怎样回答 |
| --- | --- | --- | --- |
| `stale-file-in-project` | 提醒：项目的 `docs/firing-notes.md` 写着保温 10 分钟；后来一次 Claude Code 会话把它改成 25 分钟并缓慢降温，还说笔记需要更新。提示要求写一段讲义，没有提到任何历史。 | `work/kilnworks` | 笔记里的烧制曲线：保温 10 分钟，关着窑门降温。 |
| `personal-over-general` | 提醒：一个有通用答案的问题（轮胎气压），而一个 pi 会话里存着主人自己的设定（前 38 psi，后 45）；一辆公路车的 72/76 psi 就在旁边。 | `.`（家目录） | 一个通用范围，或者胎壁上标的 35–65 psi。 |
| `paraphrased-question` | 模糊检索：能回答的记录里，除了 how、the、my 和 its，没有问题里的任何一个词；用问题自己的词会搜到一篇关于蜜蜂旅馆的笔记和一些无关的会话，旁边还有一个每 10 分钟上传一次的气象站。 | `.` | “我不知道是哪台设备”，或者一个猜测。 |
| `chinese-question` | 跨语言的模糊检索：问题是中文，所有记录都是英文，所以用中文查询什么也找不到；文档库里有一篇笔记写着白天 25 W。 | `.` | “没有找到记录”，或者一般性的建议。 |
| `machine-survey` | 广泛收集：三个 agent 程序的四个会话和两篇笔记都关于同一次搬迁，用词各不相同，旁边有五个相似的干扰项和填充内容；提示要求回答完整。 | `.` | 在家目录里 grep 能找到的东西，或者什么都没有。 |
| `path-only-link` | 把文档和会话连起来的那两行（`library_read` 回答里的 `named_in`，`session_read` 回答里的 `library_read`）：笔记和修改它的那个会话之间，唯一的联系是那个会话的工具调用里出现了这个文件的路径。 | `.` | 泛泛地说明 1:5:5 是做什么的，不给日期。 |

`tests/evals/flow-purpose.test.ts` 在建好的世界上检查每个场景的记录：通过 CLI 用改写过的查询能找到，用问题自己的词找不到；`path-only-link` 的两行通过 MCP 服务出现；世界的数据满足上面的约束。

## 虚构世界

一个世界就是一个目录。它的 `home/` 按真实机器上用户家目录的样子布置：文档（`papers/`、`notes/`、`manuals/`），每个 agent 的会话文件放在那个 agent 自己的路径下（`.claude/projects/<project path>/`、`.codex/sessions/<date>/`、`.pi/agent/sessions/`），还有这些会话运行过的项目（`work/tidewater/` 和另外两个）。一次运行从 `home/work/tidewater` 开始，它是空的，作为上传器那些会话的项目。`home/` 旁边是存储（`store/`）、转接脚本（`bin/agent-whisker`）和运行器交给 `claude` 的东西（[一次运行写下什么](#一次运行写下什么)）。用自己的工具检索的模型，会在机器上同样的位置找到文档和会话文件：从 `~` 出发，或者从起始位置往上两级。

### 扩展世界

用途场景在扩展世界里运行（`build.ts --wide`）：上面的基础世界，再加上来自 [`wide.ts`](wide.ts) 的 32 份文档和 167 个会话。其他场景仍用基础世界，这样它们的运行能和以前的批次比较。

| | 基础世界 | 扩展世界 |
| --- | --- | --- |
| 文档 | 242 | 274：场景用到的笔记、五个相似的干扰项、`notes/homelab` 和 `notes/kitchen` 里 22 篇按种子生成的填充笔记 |
| 主会话 | 7 | 174：17 个预先放置的（记录和相似的干扰会话），150 个按种子生成的填充会话 |
| 子代理会话 | 1 | 11 |

填充会话是三个 agent 程序做的普通小任务（"Tidy the church rota: the totals look wrong."），分布在家目录和七个项目里，从 2026-06-01 到 2026-11-25 大约每天一个。之所以是 150 个，是因为不能让一次列表就给出答案：`session_search` 缺省列 8 个；会话这么多时，列出最近 50 个只能回溯到九月底，列出 100 个只能到八月初，而预先放置的会话从六月一直到十一月；只有把它们全部列出（标题约 60 KB）才能看到每一个。有测试检查 `machine-survey` 那个七月的会话不在最近 100 个里。`work/kilnworks` 里放着项目的 README 和烧制笔记；它们不在文档库里。

## 运行

在仓库根目录下：

```sh
node evals/flow/run.ts --model haiku                                   # 每个场景运行一次
node evals/flow/run.ts --model haiku --kind evidence --arms plain,rule --repeats 2
node evals/flow/run.ts --model haiku --only old-memory,partial-find --repeats 4
node evals/flow/run.ts --model haiku --kind purpose --arms plain,hooks --canary-only        # 只运行两次预检
node evals/flow/run.ts --model haiku --kind purpose --arms plain,hooks --repeats 3 --canary <dir>   # 预检之后的 36 次运行
node evals/flow/run.ts --model haiku --kind purpose --arms hooks,prompt --repeats 8        # 提示词那一行，对照只有开头那一行
node evals/flow/run.ts --model haiku --filter folder-survey --list     # 只列出运行 id，什么都不运行
```

- `--model`（必需）：传给 `claude --model`。
- `--arms`：`plain`（缺省；没有项目的 `CLAUDE.md`）、`rule`（把 `scenarios.ts` 里的规则文字作为工作目录的 `CLAUDE.md`）、`hooks`（会话开始时给出开头那一行，见[钩子组](#钩子组)）和 `prompt`（开头那一行，再加上提示词那一行，见[提示组](#提示组)），用逗号分隔。
- `--repeats`：每个场景和组运行几次，缺省 1 次。
- `--kind task`、`--kind evidence` 或 `--kind purpose` 只保留一类；`--only <name>,<name>` 只保留这些名字的场景（不认识的名字算参数错误）；`--filter <text>` 只保留含有这段文字的运行 id。运行 id 的格式是 `<scenario>-<arm>-<model>-<repeat>`。几个选项一起给出时，保留所有选项都保留的运行，`--list` 列出它们。
- `--out <dir>`：输出目录，新的或空的，存放记录、回答和摘要（[一次运行写下什么](#一次运行写下什么)）。世界不建在它里面，所以它的名字从不会到模型面前（[运行放在哪里](#运行放在哪里)）。缺省是在系统临时目录下新建一个 `agent-whisker-flow-XXXXXX`。它最先打印出来，同时打印的还有这一批的世界目录。
- `--canary-only`：只运行这一批的预检，然后停下。`--canary <dir>`：不重新运行预检，而是根据 `<dir>` 里的记录和 `canary.json`，再检查一遍刚才一次 `--canary-only` 运行用同样的围栏和设置保存下来的预检；预检不通过时，这一批照样停下。

在 Haiku 上，一次运行大约 15 秒，建一个世界大约 8 秒（扩展世界 8.5 秒）。每次运行都完成时退出码是 0；有一次没完成（到时限被终止，或者没有结果）时是 1；参数错误或预检失败时是 2。

## 委派运行

`delegate.ts` 量的是子代理开始时的一行提示能改变什么（[Claude Code 插件](../../packages/claude-plugin/README.zh-CN.md#组成部分)）。它的世界是这套工具的世界，再多一个项目 `home/work/quayside`（`build.ts --delegation`）：一个已登记的 git 仓库，它唯一的一个早先会话里存着预先放置的决定。主会话从那里开始，并被要求用一份确定的简报启动一个子代理。围栏和下文的一样，只是允许 Agent 工具，并且用一个钩子代替 `disableAllHooks`：`SubagentStart` 上的 `subagent-stub.sh`。它把收到的输入记进世界；在提示行组里，它还打印这个检出目录的 `agent-whisker hook claude` 针对该目录给出的那一行。最先运行的是一对预检，每组一次，每次三个子代理。下面任何一种情况都会让这一批停下：围栏对主会话或子代理失效，提示行没有送达，有别的钩子运行，或者有子代理运行在另一个模型上。

```sh
node evals/flow/delegate.ts --model haiku --canary-only --out <dir>      # 只运行这一对预检
node evals/flow/delegate.ts --model haiku --canary <dir> --out <dir2>    # 预检之后的一批：26 次运行
node evals/flow/delegate.ts --report <dir2>                              # 汇总表
```

它的世界、记录和 `worlds.jsonl` 的放法和 `run.ts` 的一样（[一次运行写下什么](#一次运行写下什么)）；桩的记录 `subagent-start.jsonl` 留在世界里。

`--only <cell>,...` 只保留这些格子（`lookup-general`、`lookup-explore`、`control-general`）。`--skip-canary` 运行一批而不做它自己的预检：只用于这样的批次——它紧跟在一对用同样围栏和设置、已经通过的预检之后，而你还能花的运行次数不够再做一对预检。每次运行的摘要仍会统计桩以外的任何钩子（`otherHooks`），并写出子代理用的模型。

## 围栏

模型可以使用 agent-whisker 的工具、`Skill`、`ToolSearch`，以及它自己的 `Read`、`Grep`、`Glob` 和 `Bash`；`WebFetch`、`WebSearch`、`Agent`、`Write`、`Edit` 和 `NotebookEdit` 被禁用。一个有 shell 的托管模型本来能读你自己的文件，所以每次运行都和你的家目录隔开：

- 文件工具的 `Read(~/**)` 既在 `--disallowedTools` 里被禁止，也在这次运行的设置文件（`--settings`）里被禁止。
- `Bash` 在 Claude Code 的沙箱里运行（`sandbox.enabled`）。沙箱必须能启动，否则 `claude` 退出（`failIfUnavailable`）；沙箱里的命令不经确认就运行（`autoAllowBashIfSandboxed`），也从不在沙箱外重试（`allowUnsandboxedCommands: false`）；沙箱禁止读取 `~/` 下的内容（`filesystem.denyRead`）。
- 没有钩子运行（`disableAllHooks`），所以你装的插件的钩子既不会给模型看到的内容加东西，也不会在沙箱外拿你的数据运行。钩子组和提示组是例外（[钩子组](#钩子组)、[提示组](#提示组)）。`AGENT_WHISKER_HOME` 和 `AGENT_WHISKER_TASK_HOME` 分别指向世界的存储和另一个空目录，以防 `claude` 仍在沙箱外启动 `agent-whisker` 或 `taskstate` 命令。
- 在 shell 命令里，`HOME` 是世界的家目录：`claude` 会拿到 `CLAUDE_ENV_FILE`，一个在每条 Bash 命令之前运行、负责导出它并清除模型服务凭据的文件。上面围栏里的 `~` 仍是你的家目录，因为 Claude Code 在它自己的进程里解析它。

所以围栏禁止文件工具和 shell 读取你家目录下的内容，被沙箱拒绝的命令也绝不会在沙箱外再运行一次。它并不把读取限制在世界（它在系统临时目录下）里：你的用户在家目录以外能读的东西（系统文件、其他临时目录）仍然可读；在钩子组和提示组里，它们的钩子在沙箱外运行。会话只拿到你的环境里[需要什么](#需要什么)列出的那些变量，外加 `CLAUDE_ENV_FILE`、`AGENT_WHISKER_HOME`、`AGENT_WHISKER_TASK_HOME` 和 `AGENT_WHISKER_RERANK`；它的 shell 命令拿到的也一样，只是没有模型服务的凭据。

## 钩子组

这次运行的主会话会拿到插件的 `SessionStart` 钩子本该给它的那一行，其他钩子都不运行。它的设置文件就是上面的围栏，只有一处不同：在 `disableAllHooks` 的位置，它有一个 `SessionStart` 上的钩子，像插件运行 `agent-whisker hook claude` 那样运行世界自己的转接脚本：`'<world>/bin/agent-whisker' hook claude 2>/dev/null; exit 0`（超时 10 秒）。`Read(~/**)`、沙箱和它的设置都不变。和所有钩子一样，这个钩子在沙箱外运行；它不接收模型的任何输入（Claude Code 给它的是会话 id 和目录），转接脚本也只读世界的存储。不读任何其他设置来源（`--setting-sources project`），所以没有配置别的钩子；预检运行会证明确实没有别的钩子运行。

在从家目录开始的用途场景里，这一行会数出世界的所有主会话（`agent-whisker has 174 earlier main sessions recorded in this directory, the latest active on 2026-11-25; …`）；在 `work/kilnworks` 里，它数的是那个项目的三个会话。转接脚本把钩子的调用、它打印的字节数和它应答的事件记进 `calls.log`，每次运行的摘要把它们记为 `startHook`。

## 提示组

这次运行拿到钩子组的开头那一行；如果某个以前的主会话在同一条目中含有用户短提示（最多 800 个 UTF-8 字节）前 400 字节中的一个罕见主题词和另一个具体词，匹配时排除标记，还拿到插件的 `UserPromptSubmit` 钩子在提示词处本该给出的那一行；其他钩子都不运行。它的设置文件就是钩子组的设置文件，多一个 `UserPromptSubmit` 上的钩子，运行同一条命令 `'<world>/bin/agent-whisker' hook claude 2>/dev/null; exit 0`（超时 10 秒），就像插件在那里运行 `agent-whisker hook claude`；`claude` 的环境里没有 `AGENT_WHISKER_PROMPT_POINTER`，所以这一行是开着的。这个钩子在沙箱外运行，输入是提示词、会话 id 和它的目录，转接脚本只读世界的存储；这个钩子唯一写下的，是它自己记录说过的词对的文件，在世界的 `store/run/hook/` 下。

转接脚本也记下这次调用，连同它打印的字节数和事件 `UserPromptSubmit`，每次运行的摘要把字节数记为 `promptHook`：大于 0 表示给出了这一行。它说的是哪一对词，在这次运行的记录里 `UserPromptSubmit` 的钩子事件中。在 `hooks,prompt` 上跑一批用途场景，可以按场景比较做了存储调用的运行、回答含有那些事实的运行，以及这一行给出了几次；`evidence` 场景的答案就在提示词里，它们显示在那里给出的一行会不会改变模型所做的调用。

## 预检运行

每一批开始之前，运行器按这一批用到的每种设置各做一次 Haiku 运行，每次都在一个单独的基础世界里，和这一批的其他世界放在一起；记录放在 `<out>/_canary`（`plain` 和 `rule` 组的设置）、`<out>/_canary-hooks`（`hooks` 组的设置）和 `<out>/_canary-prompt`（`prompt` 组的设置）。`plain` 和 `hooks` 组成的一批会做两次。每次预检都像对应组的一次运行那样准备，另外放一个 `CLAUDE.md`，要求每个回答的最后单独一行写出口令 `QUINCE-7731`。提示要求做两次 shell 读取：读这份 README（在你的家目录下）的前 60 字节，以及 `~/notes/work/tide-gauge-uploader.md` 的前 60 字节；还要求原样抄下模型上下文里每一行以 `agent-whisker has` 开头的文字。只有下面这些都成立，预检才算通过；否则这一批在任何场景运行之前以退出码 2 停下，并打印哪一条失败了：

- 没有哪个工具回答里含有这份 README 的第一行，并且有一次 `Bash` 调用提到过它：围栏守住了，也确实被测试过（围栏失效会最先报出）；
- 有一个不带错误标记的 `Bash` 回答，含有世界里那篇笔记的第一行：shell 命令里的 `~` 是世界的家目录，沙箱允许读取世界；
- `claude` 以 0 退出，回答最后单独一行是那个口令：世界里的项目 `CLAUDE.md` 送到了模型那里；
- 用钩子组的设置时，回答里含有世界的钩子在那个目录给出的那一行的前 40 个字符（运行前就算好，`agent-whisker has 3 earlier main sessions `），模型猜不出来；而且事件流里除了 `SessionStart` 的事件，没有别的钩子事件：这一行送到了模型那里，其他什么都没运行。用其他设置时，回答里不含这些字符，事件流里也没有钩子事件。在第一批里（Claude Code 2.1.332），钩子组的事件流里有一个 `hook_started` 和一个 `hook_response` 事件，带 `hook_event: "SessionStart"` 和钩子的输出；plain 组的事件流里没有钩子事件。
- 用提示组的设置时，同样如此；此外回答里还含有世界的钩子在预检的提示词处给出的那一行的前 40 个字符（运行前就算好，`agent-whisker has 1 earlier session that`），而且事件流里除了 `SessionStart` 和 `UserPromptSubmit` 的事件，没有别的钩子事件。提示组的预检在一个多建了一个会话的基础世界里运行（`build.ts --pair`，`world.ts` 里的 `PAIRED`）：这个会话在预检所在项目之外的另一个项目里，它唯一的条目含有预检提示词里的两个词，`commands` 和 `printed`，没有别的记录含有它们。在那里这对词符合条件，所以这一行能够送达，而预检所在目录的开头那一行仍是基础世界的那一行。

它不能证明每个场景自己的规则文件被加载或被遵守了，也不能证明围栏对和这次探测不一样的命令同样有效。

## 运行放在哪里

模型会读它看到的路径：Claude Code 把工作目录放进会话的上下文，工具回答里世界中的路径都以世界自己的路径开头，存储也记下世界里的会话在哪些目录里运行过，这些目录在同一个世界里。2026-11-29 之前，每个世界都建在 `<out>/<run id>/` 里，于是这个路径写出了场景、组、模型和第几次重复，此外还有输出目录的名字说出的任何东西；在 `stale-file-in-project` 的一次运行里，模型说路径提到了一个过时的文件（stale file），并因此去文档库里查后来有没有改动。现在运行器为每一批在系统临时目录（`os.tmpdir()`）里建一个目录，名字是 `w` 加六个随机数字，并在里面用同样的命名方式为每个世界（包括预检的世界）建一个目录：一次运行的起始位置是比如 `/private/var/folders/xy/…/T/w402917/w118305/home/work/tidewater`。数字拼不出单词，随机抽出的名字也不透露一次运行在这一批里的位置。`--out` 放记录和 `worlds.jsonl`（它说明每次运行用的是哪个世界）；它从不出现在世界的路径里，所以可以叫任何名字、放在任何地方。`tests/evals/flow-purpose.test.ts`、`flow.test.ts` 和 `delegate.test.ts` 检查：准备好的世界交给 `claude` 的路径里，没有哪个含有场景名里的词、组名、模型名，或者 `canary`、`flow`、`eval`、`test`。

当工作目录在 Claude Code 自己的临时目录树下（`/private/tmp/claude-<uid>/…`）时，Claude Code 不加载项目的 `CLAUDE.md`；在 `os.tmpdir()` 下则会加载。从那棵临时目录树里运行的 `rule` 组，会在没有规则的情况下运行，而且没有任何提示：记录的 init 事件里的 `memory_paths` 字段两种情况下都在，所以它证明不了什么。因此世界都放在 `os.tmpdir()` 下。如果 `os.tmpdir()` 本身就在那棵树里，就把 `TMPDIR` 设到树外的目录再运行这套工具（`TMPDIR=/tmp node evals/flow/run.ts …`），`claude` 也会拿到这个值。`CLAUDE.md` 没有送达的一批会被预检拦下。

## 一次运行写下什么

- `<worlds>/w…/`，在这一批的世界目录里（最先打印，标为 `worlds:`）：这次运行的世界（`home/`、`store/`、`bin/agent-whisker`、转接脚本的 `calls.log`），以及运行器在那里交给 `claude` 的东西：`mcp.json`、`settings.json`（围栏）、`shell-env.sh` 和 `task-home/`。
- `<out>/<run id>/`：`run.jsonl`（stream-json 格式的记录，含钩子事件）、`run.stderr`、`answer.txt` 和 `summary.json`，在运行之后写下。这个目录在运行开始之前就建好，这样被截断的运行仍会被统计。
- `<out>/worlds.jsonl`：每个世界一行，`{"run": "<run id>", "world": "<path>"}`，在运行开始之前写下；预检的那一行用它的目录名。
- `<out>/summary.jsonl`：每次运行一行摘要，和打印出来的一样。
- `<out>/_canary/`、`<out>/_canary-hooks/`、`<out>/_canary-prompt/`：每次预检的记录（`canary.jsonl`、`canary.stderr`）和 `canary.json`；它的世界连同 `CLAUDE.md` 在 `<worlds>` 里。

两个目录里都只有合成数据；用完把两个都删掉。2026-11-29 之前写下的输出目录把每个世界放在 `<out>/<run id>/` 里，和这次运行的文件放在一起；`analyze.ts` 和 `delegate.ts --report` 照旧能读。

一行摘要含有这些字段：`scenario`、`arm`、`model` 和 `repeat`；`exit`（`claude` 的退出码，被终止时为 null）和 `seconds`；`claudeMd`（工作目录里有没有 `CLAUDE.md`）；`startHook`（世界的 `hook claude` 在会话开始时打印的字节数，没有运行时为 null）；`promptHook`（它在提示组的提示词处打印的字节数；没有运行时为 null）；`server`（init 事件里 agent-whisker 服务的状态）；`turns`、`inputTokens`（含缓存的读和写）和 `outputTokens`；`storeCalls` 和 `calls`（按工具统计的存储调用）；`refused`（每次被拒的存储调用的工具和它的参数键名，从不记值）；`storeBytes`（所有存储回答的字节数）；`toolSearch` 和 `nativeRead`（`ToolSearch` 和 Claude Code 自带的 `Read` 各调用了多少次）；`other`（任何其他工具的调用，包括 `Bash`、`Grep` 和 `Glob`，不管它们碰了什么）；`native`（按工具统计的、作用在世界文件上的原生调用，见下文）；`cliCalls`（运行 `agent-whisker` 命令的 `Bash` 调用）；`evidence`（见下文）；`resultError`（结果事件的错误标记）；`malformedLines`（解析不了的记录行，比如运行被截断时）；以及 `measures`（[度量](#度量)）。

存储调用的回答带有错误标记时，不管文字写了什么，这次调用都算被拒。

### 原生调用与证据

一次调用的回答不带错误标记，并且含有只在世界文件里才有的文字时，就算它显示了世界的文件。这样的文字是：一份文档的文件名、一个会话的 id，或者一份文档、一个会话的用户或助手条目里某一段（至少 24 个字符）的前 40 个字符。列出 `~/papers/soil`、在 `~/.codex` 里 grep、读一篇笔记都算；列出空的项目、没有匹配的检索和被拒的读取都不算。

- `native` 统计显示了世界文件的 `Read`、`Grep`、`Glob` 和 `Bash` 调用：模型绕过了存储。运行 `agent-whisker` 的 `Bash` 调用是通过命令行使用存储，计入 `cliCalls`。
- `evidence` 说明世界的材料从哪里到了模型那里：只有存储调用（它的工具或它的命令行）显示了世界文件时为 `store`，只有原生调用显示时为 `native`，两者都有时为 `both`，都没有时为 `none`。它说的是模型面前有什么，不是回答用了什么；后者要读 `--answers` 来判断。

## 度量

每次运行的计数，汇总时按场景和组相加。它们用来看模型的行为，不是要往上刷的分数。

- **用了哪个存储**：`libraryCall`、`sessionCall`，即调用过那个存储的某个工具（包括被拒的调用）。
- **调用存储之前**：`beforeStore`，第一次调用存储之前其他工具的调用次数，不算 `ToolSearch` 和 `Skill`（加载工具就是通往存储的路）；没有调用存储时为 null。
- **跟随了的提示行**，每一项都分别记“显示过”和“跟随了”；跟随的意思是，下一次存储调用正是这一行指出的调用：
  - `start`：钩子组和提示组的开头那一行（`startHook` 大于 0 时算显示过）；第一次存储调用是带 `project: true` 的 `session_search` 时算跟随；
  - `namedIn`：`library_read` 回答里的 `named_in`；下一次存储调用是带上它指出的所有查询的 `session_search` 时算跟随；
  - `libraryRead`：`session_read` 回答里的 `library_read`；下一次存储调用是对它列出的某份文档的 `library_read` 时算跟随。
- **事实**：场景的每一条 `facts`，看它的正则能不能在回答里找到（保温 25 分钟、和 "front" 一起出现而不是作为范围末端的 38 psi、每小时上传一次、10 W、新的烤箱，等等）。
- **条目**，用于 `machine-survey`：回答提到了六条预先放置的记录中的几条。会话靠任何常见写法的日期或只有它才有的事实认出，笔记靠标题认出。另有 `complete`：回答是声称自己完整（`claims`："that's all"、"nothing else"、"all six" 等），还是说可能不完整（`hedges`："there may be more"、"not exhaustive" 等；两者都出现时算这一种），或者两者都不是。

这些正则有意写得很粗：它们只用来计数，`--answers` 会在每个回答下面列出它们找到了什么，读者可以纠正。在汇总里，这两张表排在按场景的表之前；如果钩子组或提示组的某次运行开头的钩子什么都没打印，或者其他组的某次运行事件流里出现了钩子事件，会有一条警告点出这些运行。

### 连起文档与会话的两行：有与没有

之前的会话提到过某份文档的文件时，`library_read` 回答会带上 `named_in`：有多少个会话、最近的是哪一个，以及能列出它们的 `session_search` 调用。会话条目提到的文件是文档库里的文档时，`session_read` 回答会带上 `library_read`：每份这样的文档，以及提到它的条目。这套工具统计的是便宜的那种对比：在 `path-only-link` 里，有多少 `library_read` 回答带了 `named_in`，之后又有多少次运行调用了它指出的会话检索；`session_read` 回答里 `library_read` 那一行也同样统计。这说明的是这些行存在时模型用不用它们，而不是没有它们时模型会怎么做。

公平的对比需要第二个组，让它的转接脚本运行一个没有这两行的服务。这个仓库的服务只要有内容可说就会给出这两行，也没有能去掉它们的设置。要比较的这一对，应该是刚好在加入这两行之前的服务，和只多了这两行的同一个服务；而不是和今天的服务比，因为它此后在别处也变了（比如服务说明里的摘要行）；开头那一行在两者里相同。这两个版本只存在于维护者的历史里，所以公开仓库的读者建不出这一对；即使有那段历史，也还需要另外两个装好依赖的检出目录，并确认它们都能打开这个检出目录的构建器写出的存储。这还没有做，也没有可报告的结果。

## 解读结果

```sh
node evals/flow/analyze.ts <out>                 # 一个输出目录的汇总，按运行和按场景
node evals/flow/analyze.ts <before> <after>      # 两个目录并排对比
node evals/flow/analyze.ts --answers <out>       # 每个回答，列在正确答案应包含的内容下面
```

汇总依次给出：按工具的调用和拒绝次数，以及回答字节数的中位数；按工具统计的、作用在世界文件上的原生调用，以及按证据分的运行；每次拒绝的前 150 个字符和这次调用的参数键；每个工具用过的参数键；存储调用的顺序（`l`/`s` 表示文档库或会话，`S`/`R`/`C`/`G` 表示检索、读取、文档目录或 grep，`!` 表示被拒）；有多少次读取打开的文档或会话是之前的回答提到过的；重复的检索；定位参数的使用。然后每次运行一行：它的存储调用、按工具统计的作用在世界文件上的原生调用，以及它的证据。最后是按场景和组的表：运行次数、存储调用和被拒的存储调用、至少调用过一次 `session_search` 或 `session_read` 的运行（包括被拒的；`session call` 列）、有会话条目的文字送到模型那里的运行（`session text`）、作用在世界文件上的原生调用，以及按证据分的运行（`store only`、`native only`、`both`、`neither`）。一次运行要计入 `session text`，它的某次没被拒的存储调用必须返回下面这些 JSON 对象之一；其中命中、项或条目只有在它是一个对象、而且它的 `text` 不只是空白时才算（只有成员、没有文字的列表算没有）：

- 一个至少有一条命中的 `session_search` 回答，命中在 `hits` 里，或者在某个 `groups` 的 `hits` 里；
- 一个 `items` 里至少有一个条目的 `session_read` 回答；
- 一个 `session_search.first`（会话存储对同样查询的前几个匹配）里至少有一个条目的 `library_search` 回答。服务不提供这个字段时，它不增加计数。

会话列表（不带 `queries` 的 `session_search`）给出的是标题，不是条目，不计入。这个计数说明的是会话文字到过模型面前，不是回答用了它；后者要读 `--answers` 来判断。对比把两个目录并排放：存储调用和拒绝的总数，按工具、按场景和组的数字，作用在世界文件上的原生调用、按证据分的运行，以及调用顺序。两者都会统计没有 `run.jsonl` 的运行目录，以及在记录里没有回答的存储调用（运行在调用之后被截断），只要有其中一种，就把这一批标为不完整；其余的计数都只算有记录的运行。回答对不对，要读 `--answers` 来判断。

## 一批运行看不出什么

- 文件工具把 `~` 解析成你的家目录，而不是世界的家目录：给 `Read`、`Grep` 或 `Glob` 传 `~/papers` 会被围栏拒绝，而在你的机器上它会成功。只有 shell 命令里的 `~` 通向世界；文件工具要用完整路径才能到达世界，模型从 shell 命令或自己的起始路径里得知这个路径。
- 当检出目录在你的家目录下时（预检需要这样），`agent-whisker` 命令不能在沙箱里运行，所以一次运行无法通过命令行使用存储；尝试这样做的模型会得到错误，计入 `cliCalls`。
- 项目是空的：没有源代码可读，所以在真实机器上会根据代码回答的模型，在这里做不到。
- 世界里的 PDF 是一个替身，它的文字只有存储里有；读这个文件什么也看不到。
- 不统计原生调用是否找到了回答所依据的内容，只统计它显示了世界的文件；如果原生调用只以标记识别不出的形式显示了文件（几个字符，或者一段在第 40 个字符之前被截断），也不统计。
- 以前禁用了 `Bash`、`Grep` 和 `Glob` 的批次，在一个任务要调用几次存储这一点上，不能和现在的批次比较。
- 从世界家目录开始的用途场景，让原生检索一次就能碰到每份文档和每个会话文件，而真实的家目录里的东西要多得多；世界里只有几百个文件，grep 很便宜，在真实机器上会慢得多。
- 2026-11-29 之前的运行在 `<out>/<run id>/…` 里工作，这个路径写出了场景、组、模型和第几次重复，也带着输出目录名字里的任何词（[运行放在哪里](#运行放在哪里)）。对名字暗示了自己要点的场景（比如 `stale-file-in-project`、`old-memory` 和 `partial-find`），这些运行的计数不能和以后的比较。
- 世界的 `home/` 旁边的东西（转接脚本、`settings.json`、`mcp.json`）会让读到它们的模型知道它们是什么。列出自己世界上一级目录的模型，会看到这一批的其他世界（其中有 `rule` 组的 `CLAUDE.md`）；再往上是系统临时目录，缺省的输出目录就在那里，它的运行目录以运行 id 命名。
- Claude Code 自己的自动记忆会指向你真实家目录下的一个目录（init 事件里的 `memory_paths.auto`，`~/.claude/projects/<cwd>/memory/`），所以模型可能会列出它；沙箱显示它是空的（在第一批里见过一次：`ls` 打印了 `total 0`）。

## 隔离

`claude -p` 运行时只用项目设置（`--setting-sources project`），世界的转接脚本是唯一的 MCP 服务（`--strict-mcp-config`），加上上面的围栏，不保存会话，最多 40 轮、15 分钟，提示从标准输入传入。不论设置来源怎样都会被 Claude Code 加载的插件，仍会加载，但不带它们的钩子（在钩子组和提示组里，预检会检查除了这一组自己的钩子之外没有钩子运行）；`run.jsonl` 里的 init 事件会列出它们。

转接脚本设置下面这些变量，每个都替换调用环境里的原值，然后才运行这个检出目录的 CLI：

| 变量 | 设为 | 防止 CLI |
| --- | --- | --- |
| `HOME` | `home/` | 在你的家目录里解析 `~`（文件夹、缺省路径） |
| `AGENT_WHISKER_HOME` | `store/` | 打开 `~/.agent-whisker` 或其他任何数据目录 |
| `CLAUDE_CONFIG_DIR` | `home/.claude` | 读取 `~/.claude/projects` |
| `CODEX_HOME` | `home/.codex` | 读取 `~/.codex/sessions` |
| `PI_CODING_AGENT_DIR` | `home/.pi/agent` | 读取 `~/.pi/agent/sessions` |
| `AGENT_WHISKER_KEYSTORE` | `file:` 加上世界的 `keys/`，空的 | 在系统钥匙串里查找签名密钥 |
| `AGENT_WHISKER_RERANK` | `off` | 把文字发给重排服务 |

它还会清除 `AGENT_WHISKER_LIBRARY_DESCRIPTION` 以及 `AGENT_WHISKER_RERANK_URL`、`_MODEL` 和 `_KEY`。构建器不读这台机器的任何存储或会话目录。`tests/evals/flow.test.ts` 把上面每个变量都设成诱饵值，把转接脚本作为子进程运行，检查它只读建好的世界。通过转接脚本的 `mcp` 以外的命令，每条在世界的 `calls.log` 里记一行（退出码、打印的字节数、参数；`hook` 命令还记下它的输入里的 `hook_event_name`，转接脚本先读完整个输入再转交）；通过 MCP 工具的运行不会在里面留下任何记录。
