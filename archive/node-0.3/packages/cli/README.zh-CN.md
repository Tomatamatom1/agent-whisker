# @agent-whisker/cli

本指南记录 Node 版。Rust 版见[快速上手](../../README.zh-CN.md#快速上手)。 任务钩子默认关闭。下文中的任务视图、自动关联和写入者标记只在启动宿主时设置了 `AGENT_WHISKER_TASK_STATE=on` 才会生效。手动命令仍可用。

[English](README.md) · 简体中文

`agent-whisker` CLI 管理本地文档库和会话索引。参见[快速上手](../../README.zh-CN.md#快速上手)；确切的语法请运行 `agent-whisker --help` 和 `agent-whisker <command> --help` 查看。

| 任务 | 命令 |
| --- | --- |
| 设置与诊断 | `init`、`install`（macOS、Windows）、`doctor`、`status`、`version` |
| 管理文档库 | `project`、`ingest`、`exclude add\|remove`、`document remove\|restore`、`index` |
| 查找文档 | `catalog`、`search`、`grep`、`read` |
| 处理会话历史 | `sessions status\|sync\|search\|grep\|read\|wait\|forget` |
| 运行集成 | `mcp`、`service`、`nudge`、`hook` |
| 在终端里浏览全部内容 | `tui`（见[下文](#终端界面)） |

`hook claude` 是 Claude Code 插件的钩子所运行的命令：它从标准输入读取钩子的 JSON，在会话开始和子代理启动时，打印一行关于该目录中已记录会话的指引，或者什么也不打印；会话开始时，如果数据目录尚未初始化，它给出一条提示，人能看到，模型看不到；用户提交短提示（最多 800 个 UTF-8 字节）时，如果某个以前的主会话在同一条目中含有提示前 400 字节中的一个罕见主题词和另一个具体词，它打印一行，给出这两个词、会话数、最近的匹配日期和搜索调用。遇到可识别的程序消息或压缩后的续接消息，它保持安静。标记和外层消息的标识符不参与选词；`AGENT_WHISKER_PROMPT_POINTER` 是 `off` 时关掉这一行，是 50 到 5000 之间的整数时是它的时间预算（毫秒，否则是 1000）（[插件指南](../claude-plugin/README.zh-CN.md#组成部分)）。`hook codex`、`hook pi` 和 `hook antigravity` 以各自程序的形式回应会话开始：对 Codex 和 pi，说明 agent-whisker 里有什么、什么时候调用它，有指引行时再加上它；对 Antigravity，只给指引行；`hook dsh` 由 dsh 的插件在根会话开始时运行，因为 dsh 的模型能看到服务的完整说明，它只打印指引行，用纯文本，计入这个目录及其下各目录的会话；数据目录尚未初始化时，`hook codex` 和 `hook antigravity` 给出与 `hook claude` 相同的提示。没有会话索引（第一次会话同步之前）、或者这个目录里没有以前的会话时，`hook codex` 和 `hook pi` 只打印那几句说明；没有数据目录时，`hook pi` 什么也不打印；存储打不开时（比代码新，或者正被维护占用），它们都什么也不打印。`sessions wait` 供等待另一个会话的 agent 使用：作为后台命令运行时，那个会话有新条目或不再变化、或者这个目录里开始了一个新会话，它就结束，并给出读取该会话的调用（见[下文](#等待另一个会话)）。

没有启动脚本时，在仓库里运行 `node packages/cli/src/main.ts`。用 `--json` 得到机器可读的结果，用 `--cwd <directory>` 选择工作目录。带 `--json` 时，每个回答都是标准输出上的一行，第一个键是 `"schema": 1`；失败时回答 `{ "schema": 1, "error": { "code", "message" } }`，同时在标准错误上打印 `error: <Code>: <message>` 一行。退出码：0 表示成功，1 表示失败，2 表示用法错误，3 表示存储尚未初始化。`error: NotAStore:` 之后，只有在 `init` 能在那里创建存储时（数据目录不存在，或是一个空目录），才跟着一行 `run: agent-whisker init`；那里是别的东西时（较早格式的存储、放着其他文件的目录），错误本身的消息就是全部回答。`service install`、`service ensure`、`doctor` 的 `store` 一行和会话开始时的提示都按同一条规则。

`search` 和 `sessions search` 把每个位置参数当作一条查询，最多 8 条，每条最多 1024 个 UTF-8 字节。用引号把多个词作为一条查询，例如 `agent-whisker search "audit risk"`。


搜文档时，`--limit` 控制显示条数。用 `--deep` 增加召回深度，用 `--rerank-pool 50` 给最多 50 条合格候选打分。三个选项可以单独调整。
要按顺序查找紧挨着的词，需要让 shell 把双引号也传进去，例如 `agent-whisker search '"audit risk"'`。普通多词搜索优先找覆盖全部关键词的段落。搜索 `parseHTTPResponse` 也能找到 `parse_http_response`，反过来也可以。要逐处列出包含标点在内的原文匹配，用 `grep -F`。 只搜带引号的词组时，默认跳过向量和重排。普通查询没有命中时，`titles` 单列最多三个标题匹配。

`sessions search` 默认只搜用户和助手的对话；用 `--role all` 可包含工具。`--role user` 只保留人输入的内容，人在代理忙时输入的提示也算：harness 以用户条目写下的通知、其他代理的消息和中断标记显示为 `user (task-notification)`、`user (agent-message)` 或 `user (interrupt)`，不在其中。不带查询的列表在会话下面打印它最新的请求，写作 `    recent: <text>`，标题已经以它开头时不打印。带 `--json` 时，每个会话和命中都带 `nativeId`，即它所属程序自己的 id，`taskstate` 记录的就是它。`sessions grep` 搜索保留的条目（包括工具调用和保留的结果）。`sessions read --results` 还可以从未改变的源文件读出未保留的结果。`sessions read` 沿用 core 的 24 KB 预算（24,576 字节，`SESSION_READ_DEFAULT_BYTES`），是 MCP 服务 `session_read` 默认 8 KB（8,192 字节）的三倍，读到预算时会说明用哪条命令接着读。`sessions search --file <path>` 把列表或搜索限定在某个任意角色的条目里提到这个文件的会话，编辑过它的工具调用也算，不管 `--role` 保留哪些命中：`--file src/vectors.ts` 能匹配 `packages/core/src/vectors.ts:37` 和 `./src/vectors.ts`，不匹配 `my-vectors.ts` 或 `src/vectors.tsx`。

在交互式终端上，`search`、`sessions search` 和 `sessions read` 显示的文档或会话文本中的终端控制字符（转义序列，例如写剪贴板的 `OSC 52`）和 BiDi 方向覆盖字符打印为 `?`，换行和制表符保留；管道输出、`--json` 和 `read` 则逐字节打印保存的文本。

## 安装与诊断

`init` 创建数据目录，不碰数据目录以外的任何东西。密钥存储只保存重排服务的密钥：macOS 上默认存进钥匙串，其他系统默认不设密钥库（这时密钥来自 `AGENT_WHISKER_RERANK_KEY`）；要用文件保存，设置 `AGENT_WHISKER_KEYSTORE=file:/absolute/path/to/keys`；在 POSIX 系统上，密钥目录或密钥文件对同组用户或其他用户开放了权限时，会被拒绝，在 Windows 上，密钥文件的访问列表里出现你以外的账户时，也会被拒绝。在 macOS 上，通过 ssh 或终端服务器启动的会话用不了登录钥匙串（macOS 回答不允许用户交互）；这时 `doctor` 的 `rerank` 行会说明这一点，并给出把密钥保存到文件密钥库的命令，启动脚本会让每个会话从下次启动起选用这个密钥库。存储默认在 `~/.agent-whisker`；`AGENT_WHISKER_HOME` 可以改变它。

在 macOS 和 Windows 上（Windows 的差别见 [Windows](#windows)），`install --dry-run` 预览可执行的操作。用 `install --apply wrapper,init` 设置本地启动脚本和数据目录，也可以单独选择各个集成步骤。`--apply all` 选择所有有事可做的步骤，规则步骤除外。不需要任何其他程序：没有安装的程序，对应的步骤会报告无事可做。`doctor` 报告配置情况：每个客户端一行 MCP 状态；每个程序自己的那一份各一行（`claude-plugin`、`codex-plugin`、`pi-package`、`antigravity-plugin`、`dsh-plugin`）；`hook-node` 一行，说明 Claude Code 插件的任务状态钩子在登录 shell 里需要的 Node（22 或更高）；规则块单独一行，其中 dsh 的部分还会说明 dsh 有没有 task-state 技能。它在登录 shell 找到的路径上运行每个程序，只用程序自己的列表命令；读不懂的回答记为 “cannot tell”，是警告，从不算失败。在 Windows 上，它在自己的 PATH 和 PATHEXT 上查找程序，不经过登录 shell，检查 `cli`、`frameworks`、`wrapper`、各 MCP 行、`claude-plugin`、`codex-plugin`、`antigravity-plugin`、`service`、`store`、`convert` 和 `sessions`；其余各行都说明 Windows 上暂时还没有。`install` 和 `doctor` 运行的是每个程序自己的命令，这样运行一次，和平时运行这个程序一样，可能会联系它的厂商：Claude Code 2.1.332 在 `claude mcp get`、`claude plugin list --json`、`claude mcp add` 和 `claude plugin install` 时会把使用情况遥测发到 `api.anthropic.com`，除非你已经关掉了遥测，例如设置 `DISABLE_TELEMETRY=1`；而它们运行的 Codex、pi、Antigravity、DeepSeek Harness 和 Herdr 的命令，观察到什么也没有发送，两者也都不会启动会自己打开连接的 `codex app-server`。agent-whisker 自己只在 `doctor` 的 `rerank`、`embed` 和 `extract` 三行发送请求：`rerank` 一行向 `AGENT_WHISKER_RERANK_URL` 设定的重排序服务发送一段虚构的文字，重排序关闭或没有配置时什么也不发；`embed` 一行向 `AGENT_WHISKER_EMBED_URL` 设定的嵌入端点先发送一小段虚构的文字，再发送一段和片段一样长的虚构文字，语义阶段没有配置或设置被拒绝时什么也不发；`extract` 一行只在配置了提取时出现，向 `AGENT_WHISKER_EXTRACT_URL` 设定的端点发送一段虚构的发票文字。`status --json` 输出一条状态记录，涵盖存储、当前项目、索引和后台服务。存储做过嵌入之后，记录里还带上 `index status --json` 给出的那个 `vectors` 对象，文本形式则在 `index` 下多一行 `vectors`，写明模型，以及已嵌入的文档数和已建索引的文档数；没有做过嵌入的存储两者都没有。

- 在 macOS 上，`wrapper` 在 `~/.local/bin` 写两个启动脚本（Windows 上每个名字写三个文件：见 [Windows](#windows)）：`agent-whisker`，以及 `taskstate`——三行，用同一个 Node 运行这个检出目录里的 `packages/claude-plugin/bin/taskstate`，这样各程序那一份的钩子和每个程序的 shell 找到的都是同一个 `taskstate`。这两个名字中任何一个位置上已有不是安装程序写的东西（你自己的脚本、你加过一行的启动脚本、链接、目录）时，这一步拒绝执行，指出那个文件，并请你先把它移走；`doctor` 的 `wrapper` 一行也这样说。dsh 技能目录、Antigravity 插件和后台服务的 plist 的步骤和行也是如此。两个启动脚本都就位后，如果登录 shell 按名字找不到它们（新的 macOS 账户的 `PATH` 上没有 `~/.local/bin`），这一步还会说明，并给出用 zsh 时把这个目录加进去的那一行。
- 在 Windows 上，后台服务不安装任何东西：`nudge` 和 MCP 服务的启动（`mcp`）会在服务没有运行时把它启动起来，分离进程、不开窗口，`service install` 立即启动它。它靠一个文件停止：`service uninstall`，以及 `install --apply service` 对旧版本服务做的重启，会在数据目录里写 `run/stop`，服务在下一个节拍、手头这一轮做完之后取走这个文件。`doctor` 的 `service` 一行在服务没有运行时是 ok，因为那里空闲是常态，只对过时的服务或最近一轮失败的服务给出警告。
- `service status` 说明服务是否在运行、最近一轮何时开始、用了多久，文档索引最近的结果和最近的错误，以及会话这一半最近收集了什么，或者失败时的错误；`--json` 原样给出 `run/service.json`（[后台服务指南](../service/README.zh-CN.md)）。`doctor` 的 `service` 一行读的是同一个文件：最近一轮失败（`lastError`），或会话这一半最近一次失败（`lastSessions` 里有 `error`）时，它给出警告，写明每个失败的错误码、消息和本地时间，并指出数据目录里的 `run/service.log`。一轮接一轮重复出现的同一个失败（它的 `sinceMs`）在这里和 `service status` 里都写成“failing since <第一次>, last at <最近一次>”，因为 `service.log` 对这一连串失败只写一行，带的是第一次的时间。形式与服务所写不同的字段，两处都跳过。各轮都成功的服务，这一行保持原样；最近一轮离现在多久不算警告。
- 启动脚本使用 Node 和检出目录的绝对路径。Node 来自 Homebrew 时，它写的是该 formula 的 `opt` 链接（`<prefix>/opt/<formula>/bin/node`），这个链接在 formula 升级后依然有效；而不是 `Cellar/` 下带版本号的路径，Homebrew 升级后的清理会删掉那个路径。`taskstate` 用同一个 Node。`install` 只在 agent-whisker 支持的 Node 上写它，即 24.22.1 或更高、低于 25，或 26.13.0 或更高、低于 27；在其他版本上，`doctor` 的 `cli` 和 `wrapper` 两行报告失败。启动脚本运行的文件不在了（检出目录被移走，或已安装的包随它的 Node 一起被删掉）时，`wrapper` 行也报告失败；登录 shell 在启动脚本之前先找到另一个 `agent-whisker`（例如 npm 建的链接）时，它给出警告，因为在那里输入的命令和按名字调用 `agent-whisker` 的钩子会绕过启动脚本的 Node 和设置；它说出 `PATH` 里哪两个目录要调换先后。自定义的数据目录、重排用的 `AGENT_WHISKER_RERANK`（`off`、`0`、`false` 或 `no`，不分大小写，关闭重排；其他值都当作开启，不是 `on` 时 `doctor` 的 `rerank` 一行会给出警告）、`_URL`、`_MODEL`、`_THRESHOLD` 和 `_LOCAL`（[重排](../core/README.zh-CN.md#重排)）、[语义阶段](../core/README.zh-CN.md#语义检索)用的 `AGENT_WHISKER_EMBED_URL`、`AGENT_WHISKER_EMBED_MODEL`、`AGENT_WHISKER_EMBED_LOCAL`、`AGENT_WHISKER_EMBED_QUERY_TEMPLATE` 和 `AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE`、`AGENT_WHISKER_LIBRARY_DESCRIPTION`（与 MCP 服务显示的一样，经过清理并截到 200 字节），`AGENT_WHISKER_LIBRARY_FOLDERS`（设为 `on` 时，服务说明里才列出文件夹；除非文档库的主人自己打开，文件夹的名字都不列出），`AGENT_WHISKER_PRAISE`（`off` 或用户自己的一句话，同样经过清理）、密钥库 `AGENT_WHISKER_KEYSTORE`、agent 程序列表 `AGENT_WHISKER_AGENTS`，以及各 agent 程序的主目录变量 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`PI_CODING_AGENT_DIR`（连同 `PI_CODING_AGENT_SESSION_DIR`）和 `DSH_HOME`（只接受按各程序的读法得到的绝对路径）都可以写进启动脚本，这样客户端的条目就不必带环境变量。用 [Chat Completions](../core/README.zh-CN.md#chat-completions) 格式时，`_URL` 指向一个 `/chat/completions` 端点。
- 之后再运行 `install --apply wrapper` 时，安装环境没有设置的值会从原来的启动脚本里保留下来，步骤会说明保留了哪些（“keeps … from the launcher”）；设置了的值会替换原值，空值则写成空值，agent-whisker 读取时视为未设置。数据目录是例外：请再用同一个 `AGENT_WHISKER_HOME` 运行安装。
- `AGENT_WHISKER_AGENTS` 列出 agent-whisker 配合的 agent 程序：`claude`、`codex`、`pi`、`antigravity`、`dsh`，用逗号分隔，或者写 `all`。不设置时，所有程序都算在内。不在列表里的程序不会被任何安装步骤设置（包括 `--apply all`，它的步骤会显示 “off”），`doctor` 不会为它报警告，它的会话也不会被收集；已经收集的会话会保留，但不再显示。只有 `all` 能清除这个列表：空值视为没有给出。只设置一个程序只需一条命令：`AGENT_WHISKER_AGENTS=codex agent-whisker install --apply all`。`install` 的 `sessions` 步骤会在写入任何东西之前说明将收集哪些目录。
- 会话从这些目录收集：Claude Code 是 `CLAUDE_CONFIG_DIR`（默认 `~/.claude`）里的 `projects`，Codex 是 `CODEX_HOME`（默认 `~/.codex`，它压缩成 `.jsonl.zst` 的 rollout 也算）里的 `sessions`，pi 是 `PI_CODING_AGENT_DIR`（默认 `~/.pi/agent`）里的 `sessions`，Antigravity 是 `~/.gemini/antigravity`、`antigravity-ide` 和 `antigravity-cli` 里的 `conversations` 目录，dsh 是 `DSH_HOME`（默认 `~/.dsh`）里的 `sessions`。这些变量都按各自程序的读法读取，`install` 和 `doctor` 与会话收集一样：pi 接受 `~`、`~/` 和 `file://` URL，在 Windows 上还接受 `~\` 以及 Git Bash 的 `/c/…`、`/mnt/c/…` 和 `/cygdrive/c/…`；dsh 接受 `~`、`~/` 和 `~\`，空白的 `DSH_HOME` 算作没有设置；Codex 什么都不展开，所以 `CODEX_HOME=~/x` 是相对路径；Claude Code 的 `CLAUDE_CONFIG_DIR` 展开 `~` 和 `~/`。相对路径由程序按它自己的工作目录解析，别的进程无从知道，所以这样的值按主目录收集，`install` 也不为它写任何东西。`install` 按给定的原样使用绝对路径，所以在 Windows 上没有盘符的根路径仍在当前盘上，在 macOS 上符号链接之后的 `..` 指向文件系统给出的那个目录。Codex 的 `archived_sessions/` 不读取：被收集之前就已由 Codex 归档的会话不会被收集，之前已收集的会话照常留存。
- 重排服务的密钥从不写进启动脚本。设置了 `AGENT_WHISKER_RERANK_KEY` 时，`install --apply wrapper` 把它保存在密钥库里；检索进程自己的环境里没有这个变量时，就从密钥库读取。启动脚本里写着密钥时，`install` 和 `doctor` 会报告出来，`install --apply wrapper` 会先把那个密钥移进密钥库，再重写启动脚本。重排地址里带用户名或密码时，`install` 会拒绝，因为启动脚本会把它们给本机每个用户看到；交给它的地址，查询部分有名为 `key`、`api_key`、`apikey`、`api-key`、`token`、`access_token`、`secret`、`password`、`sig`、`signature` 或 `auth` 的参数（不分大小写）时，它也拒绝（`api-version` 这样的参数可以通过）。拒绝时它说出参数名，从不显示参数值，并说密钥要放进 `AGENT_WHISKER_RERANK_KEY`，这个密钥以 bearer 令牌发送，所以只从查询部分接收密钥的重排服务不能用。已经写着这种地址的启动脚本保留它，照常工作，`doctor` 的 `wrapper` 一行会给出警告，建议与此相同。密钥和它随附的重排地址的源（协议、主机和端口）一起保存，只发往那里：保存的密钥属于另一个地址，或者因为是旧版本保存的而没有地址时，`install` 和 `doctor` 会说明它因此不会被发送；没有 http 或 https 地址时，`install` 不保存密钥。地址是通往另一台机器的明文 `http://` 时（`localhost`、`127.0.0.0/8` 和 `[::1]` 以外的地址），`doctor` 的 `rerank` 一行会给出警告，`install` 也会说明。密钥库只保存一个密钥，属于重排地址。
- 语义阶段不发送密钥，所以也没有密钥要保存。`install` 仍然让 `AGENT_WHISKER_EMBED_URL` 遵守重排地址要遵守的规则，因为启动脚本本机每个用户都读得到：地址里带用户名或密码时拒绝；交给它的地址，查询部分有上面所列名称的参数时也拒绝；拒绝时说出参数名，从不显示参数值，并说要改用不需要密钥的地址。已经写着这种查询的启动脚本保留它，`doctor` 的 `wrapper` 一行会给出警告。
- 两个模板（`AGENT_WHISKER_EMBED_QUERY_TEMPLATE` 和 `AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE`）和文档库说明一样是自由文本，启动脚本按给定的原样加引号写入，花括号和引号都包括在内；语义阶段拒绝的模板在改好之前一直被拒绝，`doctor` 的 `embed` 一行会说明原因。嵌入地址是指向非回环主机的明文 http 时，`wrapper` 步骤和 `doctor` 的 `embed` 一行都会警告查询和文档文本会以明文在网络上传输，与重排地址的做法相同。
- `doctor` 的 `embed` 一行紧跟在 `rerank` 之后。没有设置 `AGENT_WHISKER_EMBED_URL` 和 `AGENT_WHISKER_EMBED_MODEL` 时它是 `ok`，并写明 “not configured”。设置了它们，就嵌入一小段文字，写明模型和端点用了多久，再发送一段和片段一样长的虚构文字，然后写明 `derived/vectors.db` 里有什么、该阶段会嵌入什么，例如 “8944 documents embedded”。下面每一种情况都是警告，有命令或设置可用时，这一行会写出来：设置被拒绝（包括不能用的模板，原因里写明是哪个）；端点不回答，或它的地址是指向另一台机器的明文 http；端点拒绝片段长度的文本（长片段于是只用前一部分嵌入：给服务器更大的批大小和上下文，再运行 `agent-whisker index embed --retry`；[core 指南](../core/README.zh-CN.md#语义检索)写有 llama-server 的参数）；向量属于 `AGENT_WHISKER_EMBED_MODEL` 以外的模型，由 `AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE` 给出的模板以外的段落模板生成，或由代码的其他修订版生成（`agent-whisker index embed` 重新生成它们之前，检索会忽略这三种向量）；有些文档是用截短的文本嵌入的（端点能接受整个片段后，`--retry` 会把它们完整嵌入）；端点永久拒绝了一些文档（`--retry` 嵌入它们之前，它们只能按词找到）；`vectors.db` 读不出来；该阶段会发送的文档还没有向量。最后这个数是精确的（`store.vectorPending`）：高于该阶段所嵌入层级的文档，即个人级文档要等 `AGENT_WHISKER_EMBED_LOCAL` 打开，不在其中，所以这一行不会永远为从不发送的文档发出警告。这一行只读取 `vectors.db`，从不创建它。
- `mcp-claude`、`mcp-codex`、`mcp-pi` 和 `mcp-antigravity` 通过客户端自己的命令（`claude mcp add --scope user`、`codex mcp add`、`pi mcp add`、`agy mcp add`）在用户级别注册 `<launcher> mcp`；`--apply mcp` 指定全部五个客户端步骤。客户端已经关掉的条目（Codex 的 `enabled`、pi 的 `enabled: false`、Antigravity 和 dsh 各自的设置）会被报告出来，并保持关闭。
- `mcp-dsh` 设置 DeepSeek Harness，它没有这样的命令。dsh 用几层补丁文件组成每个 profile：先是 profile 自己的 `$DSH_HOME/profiles/<name>/cordis.patch.yml`，然后是每个 profile 都读取的主目录层 `$DSH_HOME/cordis.patch.yml`（默认 `~/.dsh`）。主目录层不存在时，这个步骤写入它和其中 agent-whisker 的条目：先写一个临时文件，再把它链接到位，所以这个文件要么完整，要么不存在，写入中断时留下的临时文件会在下一次运行时清掉；否则给出要加进去的那一行。不管 Magpie 列出了什么，它只看这些文件，`--via magpie` 也不适用于它。profile 自己文件里的条目只服务那个 profile；有些 profile 有条目、有些没有时，这个步骤不写主目录层（否则有条目的 profile 会得到两份服务），并列出没有条目的 profile。客户端已经有一个命令不同的条目时，安装程序不动它，并在消息里给出该客户端的删除命令。
- Magpie 的条目已经列出的客户端，继续由 Magpie 负责。`--via magpie` 把其余客户端交给 Magpie，而不是直接注册。Magpie 会把它的 Library 重新分发到各个 agent 的配置里，所以影响可能不止新加的这个条目。即使 Magpie 成功退出，安装程序也会检查有没有分发错误。
- MCP 步骤之后，每个程序通过它自己的命令装上它自己的那一份，`--apply all` 包括这些步骤。从别处装的同名那一份不会被改动，消息里会给出移除它的命令；被关掉的保持关闭。
- `claude-plugin` 通过 `claude plugin install agent-whisker --marketplace <checkout> --scope user` 从当前检出目录安装 Claude Code 插件。
- `codex-plugin` 把同一个目录作为 Codex 插件交给 Codex：该 marketplace 还没添加时先运行 `codex plugin marketplace add <checkout>`，然后运行 `codex plugin add agent-whisker@agent-whisker`，它也会替换别的版本的副本。之后这一步会说明：Codex 只在你信任这些钩子之后才运行它们，下次启动时会问，插件每次更新后还会再问；还说明加哪个可写根目录可以让每次 `taskstate` 写入不必再确认。`doctor` 给出插件的版本（与这个检出目录的版本对比）以及它是否启用；钩子是否已被信任由 Codex 自己显示（`/hooks`），`doctor` 不读取，因为只有 `codex app-server` 列出它，而它会自行打开网络连接。 检查先运行 `codex plugin list --json --marketplace agent-whisker`。只有确认插件已启用、来自本仓库且版本一致时才跳过全局市场查询。移除时仍检查所有市场。
- `pi-package` 运行 `pi install <checkout>/packages/pi-extension --no-approve`；pi 已经从别的来源装了这个扩展时，它不会在旁边再装一份。
- `antigravity-plugin` 运行 `agy plugin install <checkout>/packages/antigravity-plugin`，它也会替换较旧的副本。agy 不记录插件从哪里装来，所以这一步把 agy 那份副本的文件和这个目录的文件逐一比较；文件不同的副本，只有当它的 `hooks.json` 运行 `agent-whisker hook antigravity` 时才算作我们的旧副本，否则拒绝执行，并给出 `agy plugin uninstall agent-whisker`。
- `dsh-skill` 写入 `$DSH_HOME/skills/task-state/`（默认 `~/.dsh`）：task-state 技能、`agents/review.md` 和 `review-perspectives.md`，前提是这个目录不存在，或者里面是安装程序自己写的这几个文件（它的 `SKILL.md` 是 task-state 技能：看名字，以及描述里讲的 `taskstate` 命令），中断的写入留下的临时文件会被清掉；目录里有别的文件，或者 `SKILL.md` 是你自己写的，就拒绝执行。dsh 没有安装技能的命令。
- `dsh-plugin` 给 dsh 装上 agent-whisker 的插件（见 [dsh 插件指南](../dsh-plugin/README.zh-CN.md)）：在主目录那一层里多一项，即 `agent-whisker-plugin` 这一行，它写明这个检出目录里的 `packages/dsh-plugin/index.js`，并把 `wrapper` 步骤写的 `launcher` 和 `taskstate` 作为它的 `config`。主目录那一层不存在、也没有哪一层有条目时，它写入这一层（服务器的条目和这一行）；这一层恰好是安装程序写的内容时（只有条目，或者还有一行属于别的检出目录或启动脚本），它整个重写，保留条目的命令；你自己的文件，或者是符号链接的主目录那一层，从不改动，这一步会给出要加进去的那一行，或者用来替换它找到的那一行。dsh 在启动时读取插件，所以之后要重启它。`install --remove dsh-plugin` 从安装程序自己写的文件里去掉这一行，别的文件则给出要删的那一行。`doctor` 的 `dsh-plugin` 一行检查：主目录那一层里的这一行（profile 自己的文件关不掉它，因为 dsh 先应用那一层）、它写明的文件、两个路径是不是可执行文件、dsh 的版本和插件的 `checked.json`，以及插件的加载记录（`$DSH_HOME/agent-whisker-plugin.json`）和收集到的最新一个 dsh 主会话：没有加载时说“dsh sessions since … ran without the plugin”。文字有没有到达模型，它判断不了。没有这一行时，dsh 得不到开头那一行提示、任务视图、条目里写明的写入者以及提醒；无论有没有这一行，在 `workspace-write` 下，模型第一次用 `taskstate` 写入都会被它的沙箱拒绝，要等你批准（用 dsh 自己的 `additionalWritableRoots` 可以避免，需手动设置：见 [dsh 插件指南](../dsh-plugin/README.zh-CN.md#可写的任务状态目录)）。
- `install --remove` 通过各个程序自己的命令移除它的那一份（见 [移除 agent-whisker](#移除-agent-whisker)）：`claude plugin marketplace remove agent-whisker`，它同时卸载插件；`codex plugin remove agent-whisker@agent-whisker`，然后 `codex plugin marketplace remove agent-whisker`；`pi remove <source>`；`agy plugin uninstall agent-whisker`。dsh 没有这样的命令，所以安装程序自己删除 `$DSH_HOME/skills/task-state` 和它自己写的主目录那一层。某个程序在 `AGENT_WHISKER_AGENTS` 里关掉时，它的这一步显示 “off”，`doctor` 会指出它仍有的那一份，并给出移除它的命令。
- `rules-codex`、`rules-pi`、`rules-antigravity` 和 `rules-dsh` 在该客户端的模型读取的全局指令文件里加一个带标记的块：Codex 是 `AGENTS.override.md`（有内容时），否则是它的 `AGENTS.md`（在 `CODEX_HOME` 中，默认 `~/.codex`）；pi 是它的 agent 目录（`PI_CODING_AGENT_DIR`，默认 `~/.pi/agent`）里 `AGENTS.override.md`、`AGENTS.md`、`AGENTS.MD`、`CLAUDE.md`、`CLAUDE.MD` 中找到的第一个，一个都没有时新建 `AGENTS.md`；Antigravity 是 `~/.gemini/config/rules/agent-whisker.md`，这一点只来自它的文档；dsh 是 `$DSH_HOME/AGENTS.md`（默认 `~/.dsh`）。`--apply rules` 指定全部四个步骤；`--apply all` 不包括它们，因为它们会写进人写的文件。没有配置服务的客户端什么也不会得到；`rules-claude` 只做报告，因为 Claude Code 开头那一行提示来自插件；只有 `claude-plugin` 步骤找到了已启用的插件，它才会说插件给了这一行。对 Codex、pi、Antigravity 和 dsh，只要它们的那一份已安装并启用，这一步就不再提供规则块，因为那一份会给出规则块的第一、二、四、五行，并在工作目录里有以前的会话时，用开头那一行提示代替第三行（Codex 的插件要等你信任了它的钩子才会给，安装程序看不到这一点；dsh 完整显示服务的说明，它插件的那一行只给出开头那一行提示）；程序读取的文件里已经有的规则块就是第二份，这一步会指出它，并给出 `install --remove rules-<client>`；没有那一份时，仍然提供规则块，并说明原因。预览会打印规则块。`install --remove rules`（或单个规则步骤）把规则块取出来，每个文件的其余部分逐字节保持不变；文件里只有规则块时，删除整个文件。符号链接、还有其他硬链接的文件、只读文件、不是 UTF-8 的文件，以及损坏的标记行都会被拒绝，并说明原因。 若无法确定插件或扩展包的状态，安装器会保留原文件，诊断命令会提示先核实集成状态。
- `--apply herdr-mod` 在复制应用 mod 之前先用 `herdr-app check` 校验它，并拒绝替换无法识别的已有安装。见 [Herdr 指南](../herdr-plugin/README.zh-CN.md)。

`index repair` 用于修复错误信息或 `doctor` 报告为损坏的派生文件：这时会出现一条 `error: Corrupt:`，提到 `state.db`、`index.db` 或 `sessions.db`，以及这个命令。它在维护屏障下删除 `derived/`，然后从 `truth/` 重建状态、文档索引，以及（留存了会话时）会话索引，其中会话索引通过一次普通的会话同步重建，这次同步也会像 `sessions sync` 那样收集新的会话内容；然后打印它重建了什么。它最多等待 30 秒，让后台服务、MCP 服务和其他命令做完手上对存储的操作；否则以 `BarrierTimeout` 失败，并说明后台服务是否在运行。健康的存储从来不需要它。`error: StorageFailed:` 不是损坏，这个命令也帮不上忙：存储中的某个文件无法打开、读取或写入，这一行会写出是哪个文件以及系统给出的原因（权限、磁盘已满、I/O 错误）；解决之后再运行原来的命令。

`index repair` 在 `derived/vectors.db` 完好时保留它：身份和版本是当前代码的，`PRAGMA quick_check` 通过，且每一行向量的长度与 `dims` 给出的一致。损坏的文件随 `derived/` 的其余部分一起删除，`index repair --vectors` 连完好的也删除。配置了语义阶段时，修复随后把向量补到与重建的索引一致：它先打印索引和会话重建的结果，再像 `index embed` 那样嵌入；终端是交互式时在 stderr 上显示一行进度，使用 `--json` 时把这次同步自己的结果放在 `vectors` 里。仍与索引一致的保留向量不发任何请求，所以修复一个 `vectors.db` 完好的存储什么也不发送。用了 `--vectors` 或文件损坏时，所有内容都要重新嵌入，在大的资料库上，修复花的时间就和第一次 `index embed` 差不多：在一个有 8,944 篇文档的资料库上，通过本地的 `llama-server` 并与 GPU 共享，花了 40 分钟，`vectors.db` 为 146 MB。端点连续失败三次，或 `SIGINT`、`SIGTERM` 让命令停下时，已嵌入的部分保留，输出会明确说向量不完整：`derived/` 的其余部分已经重建，检索照常工作，只在已嵌入的文档里按语义找。这时退出码因端点是 1，因信号是 130 或 143，因为修复没有完成，之后 `agent-whisker index embed` 从这里继续。没有配置时，修复不发请求，保留的 `vectors.db` 原样不动，用了 `--vectors` 时则不留下它。设置被拒绝时，它用一行说明原因，退出码为 0。

`agent-whisker index embed` 生成[语义检索](../core/README.zh-CN.md#语义检索)的文档向量：先让索引追上最新状态，再把索引里有而 `derived/vectors.db` 里没有的内容分批嵌入，每批几百个片段，直到没有待处理的内容，并且在服务工作期间不持有任何锁。它需要 `AGENT_WHISKER_EMBED_URL` 和 `AGENT_WHISKER_EMBED_MODEL`（没有设置或设置有误时是用法错误，退出码 2，并说明原因），可以从上次停下的地方继续。它打印嵌入了什么；使用 `--json` 时输出结果 `{ state, model, embedded, shortened, failed, pending, ms }`；终端是交互式时，在 stderr 上显示一行进度。没有待处理内容时退出码为 0；服务连续失败三次时退出码为 1 且 `state: "failed"`，已嵌入的部分保留，并打印还有什么待处理。服务不肯整个接受的片段用它的前一部分嵌入，该文档算作已截短；在任何长度都以 HTTP 400、413 或 422 被拒的文档记为失败，在它改变之前不再尝试；输出写明两者各有多少，以及重做它们的命令。`agent-whisker index embed --retry` 把失败的和截短的文档重新变成待嵌入，再嵌入一次；`--retry` 只能和 `index embed` 一起用。一旦有了向量，`index status` 会加一行 `vectors:`（模型、向量长度、文档数和片段数、有截短时的截短数、失败数，段落模板不是默认值时还有它），其 `--json` 里加上 `vectors`，其中总有 `vectors.passage` 和 `vectors.shortened`；`vectors.db` 读不出来时，索引那几行照旧，一行 `vectors:` 给出错误，`--json` 里没有 `vectors`。`status` 用单独一行显示同样的向量，还有的话再写出该阶段还要嵌入的文档数和截短数。`SIGINT` 或 `SIGTERM` 会让它在两篇文档之间停下，已嵌入的部分保留，退出码为 130 或 143。

两个变量都设置时，`search` 在存储打开之前嵌入查询和 `--question`，所以请求期间不持有锁，并把最近的片段作为又一个列表加入。`--no-semantic` 在这一次调用里不用它。只由向量找到的命中显示 `queries: none (found by meaning)`；`--json` 带有 `semantic`（`{ applied, candidates }` 或 `{ applied: false, reason }`），由它排过名的命中带 `semantic: true`；要求了这一阶段却没有生效时（服务不可用或太慢、还没有向量、模型不同），文本输出的末尾有 `note: semantic search not applied: <reason>`。没有设置变量时，什么都不变，也不发送任何请求。

运行 `agent-whisker index gc` 会在独占维护锁下回收未使用的 blob 文件。它可以删除旧版留下的 PDF 和 Word 原件副本，不会删除源文件或任何版本的提取文本和大纲。使用 `--json` 时，`checked` 是检查的 blob 文件数，`removed` 是删除数，`reclaimedBytes` 是被删文件的字节数之和。临时文件和空分片目录也会清理，但不计入这些统计。

## 各 agent 程序

`install --apply all` 会为 `AGENT_WHISKER_AGENTS` 中已安装的每款程序完成接入：

| 程序 | 安装步骤 | MCP 工具之外的能力 |
| --- | --- | --- |
| Claude Code | `mcp-claude`、`claude-plugin` | `SessionStart` 与 `UserPromptSubmit` 指引、`taskstate` 钩子与技能、`review` 与 `recall` 子代理（[指南](../claude-plugin/README.zh-CN.md)） |
| Codex | `mcp-codex`、`codex-plugin` | 在 `/hooks` 中信任后启用 `SessionStart` 与 `UserPromptSubmit` 指引及 `taskstate` 钩子（[指南](../claude-plugin/README.zh-CN.md)） |
| pi | `mcp-pi`、`pi-package` | 系统提示说明与开场指引、`/agent-whisker`、`agent_whisker_wait`、`taskstate` 钩子与技能（[指南](../pi-extension/README.zh-CN.md)） |
| Antigravity | `mcp-antigravity`、`antigravity-plugin` | 常驻规则、`SessionStart` 与 `PreInvocation` 钩子、`taskstate` 技能、`review` 子代理（[指南](../antigravity-plugin/README.zh-CN.md)） |
| DeepSeek Harness | `mcp-dsh`、`dsh-plugin`、`dsh-skill` | 根会话开场指引、`taskstate` 上下文与技能（[指南](../dsh-plugin/README.zh-CN.md)） |

## 外部工具

- **文档转换工具**：`PATH` 上的 Poppler `pdftotext` 提取 PDF 正文；装有 `qpdf` 时可提取 PDF 书签并为 `extract` 按页切分；导入 `.docx` 需要 Pandoc `>=2.15`。导入 PowerPoint 文件（`.pptx`）需要 `pandoc --list-input-formats` 列出 `pptx`。Markdown 和纯文本不需要这些工具。
- **表格和文字识别**用 Python `>=3.8`（Unix 上的 `python3`，Windows 上的 `python`）读取表格，macOS 用 Apple Vision 识别图片，其他系统和扫描 PDF 用 `tesseract`，用 Poppler 的 `pdftoppm` 渲染 PDF 扫描页。运行 `agent-whisker doctor` 可检查这些程序。
- **重排服务（可选）**：运行 `install --apply wrapper` 时设置 `AGENT_WHISKER_RERANK_URL`、`AGENT_WHISKER_RERANK_MODEL`、`AGENT_WHISKER_RERANK_KEY`，按需设置 `AGENT_WHISKER_RERANK_THRESHOLD`（或用 `AGENT_WHISKER_RERANK=off` 关闭）；见[重排](../core/README.zh-CN.md#重排)，回环层级开关也在那里。
- **嵌入端点（可选）**：运行 `install --apply wrapper` 时设置 `AGENT_WHISKER_EMBED_URL` 和 `AGENT_WHISKER_EMBED_MODEL`，按需设置 `AGENT_WHISKER_EMBED_LOCAL`、`AGENT_WHISKER_EMBED_QUERY_TEMPLATE` 和 `AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE`（模型卡要求加在被嵌入文本前后的文字），这样每个程序都用上[语义阶段](../core/README.zh-CN.md#语义检索)。然后用 `agent-whisker index embed` 生成向量，`doctor` 的 `embed` 一行会说明它是否可用。这里没有密钥要设置。
- **Magpie 与 Herdr（可选）**：用 `install --apply mcp --via magpie` 通过 Magpie 分发 MCP 条目，用 `install --apply herdr-plugin,herdr-mod` 接入 Herdr（见 [Herdr 指南](../herdr-plugin/README.zh-CN.md)）。

## npm 包

整个工具是一个 npm 包。`node scripts/package.ts pack <directory>` 用本检出目录里受 Git 跟踪的文件构建它，把 `agent-whisker-<version>.tgz` 写到那个目录：CLI 和它依赖的各个工作区是由 Node 自带的类型剥离生成的 JavaScript（Node 不处理 `node_modules` 下的 TypeScript），随包内联的运行时依赖（`jieba-wasm` 与 `yaml`），还有 `install` 交给各个 agent 程序的每个目录和各份指南；没有安装脚本。每个 `v*.*.*` 标签都会把这个包以 `agent-whisker` 为名发布到 npm，第一个版本是 `0.1.0`。用 `npm install -g agent-whisker` 安装已发布的包，或用 `npm install -g <tarball>` 安装本地构建的包，之后（在 Unix 上，若 `npm prefix -g` 设为 `~/.local`，npm 创建的 `~/.local/bin/agent-whisker` 软链接会占用 `install` 拒绝覆盖的启动器路径，请使用 Node 默认全局前缀或其他前缀安装后再运行 `install --apply wrapper`）：

- 先运行 `agent-whisker install --dry-run`，再运行 `agent-whisker install --apply all`，安装方式和检出目录一样；它们交给 agent 程序的每个路径都在已安装的包里（`npm root -g` 给出它所在的目录），启动脚本运行的是其中的 `packages/cli/src/main.js`。
- 更新时，用同样的方式安装新版本的包，然后运行 `agent-whisker install --apply all`：它替换 Codex、agy、dsh 和 Herdr 应用各自保存的副本，并重启后台服务；再重启各个 agent 程序，在此之前它们的 MCP 服务运行的还是旧代码。
- Node 版本管理器按 Node 版本分别保存全局包。启动脚本一直运行它所写的那个 Node 的包，直到那个 Node 被删掉，这时 `doctor` 的那一行报告失败；在你现在用的 Node 下重新安装这个包并运行 `install --apply all`：它重新写入启动脚本，并给出移除它在别处找到的 Claude Code 和 Codex 插件的命令；pi 的包和 Herdr 的插件仍指向旧路径，直到你用 `pi remove` 和 Herdr 自己的命令把它们移除。
- 卸载时运行 `agent-whisker install --remove all`（见[移除 agent-whisker](#移除-agent-whisker)）：它先移除后台服务，免得 launchd 不停地重启一个启动脚本已经不在的服务，最后才移除启动脚本；它的最后一行给出 `npm rm -g agent-whisker`，用来删掉这个包。
- `node --test tests/package.test.ts` 构建这个包，在离线状态下用 npm 把它装进一个虚构的前缀和主目录，并检查所有转换后的模块与内联依赖都能正常加载，且已安装副本的回答与检出目录一致。

## 移除 agent-whisker

```sh
agent-whisker install --dry-run --remove all   # 会移除什么、会留下什么；什么也不改
agent-whisker install --remove all
```

`--remove all` 移除 `install` 在这台 Mac 上放的东西，而且只移除这些：先是后台服务，然后是 Herdr 的 mod 和插件链接、规则块、每个程序的那一份和 MCP 条目（通过程序自己的移除命令）、Magpie 的条目（只在它运行启动脚本、且只留在这台电脑上时），最后是两个启动脚本；`--remove <steps>` 只移除指定的步骤。你自己的文件从不改动：规则块只取出标记之间的部分；你的文件里属于 agent-whisker 的条目或那一行，会指出来并给出要删的行。不是安装程序写的东西会被指出并保留。Herdr 的 pi 集成是 Herdr 自己的，会保留（`herdr integration uninstall pi`）；Herdr 只在运行时才能解除插件链接。只要还留着会运行启动脚本的东西，启动脚本也会留着；那些东西去掉之后，再运行一次这条命令。在 Windows 上，`--remove` 以同样的方式移除已在那里实现的步骤（后台服务，用它的停止文件停掉；启动脚本、MCP 条目，以及 Claude Code、Codex、Antigravity 的那一份），每个启动脚本的三个文件逐个处理，`.local\bin` 目录本身保留；对其他步骤，它会说明该步骤尚未支持 Windows，并视为没有可移除的东西；末尾的说明给出删除数据目录和任务状态的 PowerShell `Remove-Item` 命令，`AGENT_WHISKER_KEYSTORE=file:<folder>` 指向的密钥库目录会保留（Windows 上没有默认密钥库）。

会留下的：数据目录（`~/.agent-whisker`，或 `AGENT_WHISKER_HOME`）、任务状态（`~/.local/state/agent-whisker-task`，`AGENT_WHISKER_TASK_HOME` 是绝对路径时为它；相对路径的值会被忽略，和 `taskstate` 一样）、密钥库里保存过的重排序密钥，以及安装程序建的目录（已经清空）。命令的最后几行给出删除这两个目录的 `rm -rf`，以及从 npm 安装时用的 `npm rm -g agent-whisker`；检出目录直接删除即可。

## Linux

Linux 上，`npm install -g agent-whisker` 会安装 `agent-whisker` 和 `taskstate`。运行 `agent-whisker init`，然后用 `agent-whisker sessions sync` 按需同步，或用 `agent-whisker service run` 在前台持续同步。要让它随登录启动，可在 systemd `--user` 服务的 `ExecStart` 里填写可执行文件的绝对路径及参数 `service run`。手动注册 MCP 时同样用绝对路径，参数为 `mcp`；Linux 上 `install` 完全不可用，`--dry-run` 也一样：它报告 `NotAvailable`。

## Windows

在 Windows 上（目前只在 Windows 11 上运行过），`init`、`install`、`doctor`、后台服务和 MCP 服务都能用，可以从仓库运行，也可以从 npm 包运行，差别见下文；本指南的其余部分照常适用。

### 需要什么

- Node 24.22.1 或更高、低于 25 的版本，或 26.13.0 或更高、低于 27 的版本，放在 `PATH` 上。`install` 把运行它的那个 Node 的真实路径写进启动脚本。
- Git for Windows。Claude Code 在 Git Bash 里运行插件的钩子；`install` 和 `doctor` 依次在 `CLAUDE_CODE_GIT_BASH_PATH`、`ProgramFiles` 下的 `Git\bin`、以及 `PATH` 上 `git.exe` 的旁边找它，找不到时会说明。命令作为一整个字符串给出的 `taskstate run` 也在 Git Bash 里运行；在 `--` 之后分开给出各个词时，不需要任何 shell。
- 为读取 PDF，Poppler 的 `pdftotext` 要排在 `PATH` 上其他同名程序之前。Git for Windows 自带的是 Xpdf 的：`doctor` 会指出它，`ingest` 拒绝用它读 PDF。

### `install` 设置什么

`install --dry-run` 和 `install --apply` 的步骤和参数与 macOS 相同，差别如下。

- **查找程序。** 在 `PATH` 的每个目录里，用程序名加上 `PATHEXT` 的每个扩展名查找：一个 `.exe`，或者 npm 为 Codex 和 pi 写的 `.cmd` 外壳。`install` 从不修改你的 `PATH`；启动脚本所在目录不在其中时，`wrapper` 步骤会打印把它加入你的用户 `PATH` 的 PowerShell 命令行。
- **启动脚本。** `wrapper` 在 `%USERPROFILE%\.local\bin` 里为 `agent-whisker` 写三个文件，为 `taskstate` 也写三个：`<name>.mjs`，里面是随带的设置和固定的 Node，MCP 条目、后台服务和各程序的那一份都以 `node.exe <name>.mjs` 运行它；`<name>.cmd`，cmd.exe 和 PowerShell 按名字找到它；`<name>`，一个 Git Bash 按名字找到的脚本，Claude Code 的钩子就在那里找这个命令。每种 shell 只认其中一种，设置只在 `.mjs` 里写一次。没有 `.ps1`。
- **MCP 条目。** 每个程序都通过它自己的命令注册 `<node.exe> <launcher folder>\agent-whisker.mjs mcp`，所以程序和服务之间没有 shell；dsh 补丁文件里的那一行也这样写。`--via magpie`，以及 Magpie 提供服务的程序，在 Windows 上未验证：这一步会这样说，并且什么也不改。
- **各程序的那一份。** Claude Code 的插件保留它的钩子行，由 Git Bash 运行。Codex 的插件给每个钩子一个 `commandWindows`，按名字调用 `taskstate` 或 `agent-whisker`；Codex 在 PowerShell 里运行它，而且要你信任之后才运行钩子。Antigravity 的 `hooks.json` 是为 `cmd.exe` 生成的：`install` 把插件复制到临时目录，把这个文件写进副本，用 `agy plugin install` 安装副本，再删除该目录。
- **临时目录。** 每个客户端的检查所在的空目录，以及 Antigravity 插件的副本，都建在 `TEMP` 下，其次是 `TMP`，再其次是绝对路径的 `TMPDIR`，从不建在 `\tmp` 下；三者都没有设成绝对路径的目录时，需要它的步骤和检查行会失败并说明原因。
- **后台服务。** 不向 Windows 注册任何东西：没有登录项、没有计划任务、没有启动项。服务没有运行时，`nudge` 和 MCP 服务的启动会把它启动起来，分离进程、不开窗口，工作目录是你的主目录；它的输出追加写入数据目录里的 `run/service.log`，一个停止文件让它结束（见上面关于服务的那一条）。
- **重排序密钥。** 默认没有密钥库：在执行搜索的程序的环境里设置 `AGENT_WHISKER_RERANK_KEY`，`install` 会说它没法保存密钥。设置 `AGENT_WHISKER_KEYSTORE=file:C:\keys`（你自己的目录）时，密钥保存在一个访问列表里只有你的账户的文件里；有任何其他条目的文件会被拒绝，并给出修复它的两条 `icacls` 命令。
- **从 npm 安装。** npm 把 `agent-whisker`、`agent-whisker.cmd` 和 `agent-whisker.ps1` 写进它的全局前缀目录（默认是 `%AppData%\npm`），它们用 `PATH` 上的 Node 运行这个包。运行 `install --apply wrapper` 之后，`%USERPROFILE%\.local\bin` 里的启动脚本用固定的 Node 运行已安装的包；把它的目录在 `PATH` 上排在 npm 的前面，`doctor` 的 `wrapper` 一行在没排好时会这样说。
- **Windows 上没有的步骤。** `herdr-pi`、`herdr-plugin`、`herdr-mod`、`pi-package`、`dsh-skill`、`dsh-plugin` 和各规则步骤，报告为 Windows 上暂时还没有；`doctor` 的 `pi`、`pi-package`、`dsh-plugin`、`hook-node`、`rules`、`herdr-mod` 和 `ssh` 各行也这样说。`--apply all` 在 Windows 上不包含它们；单独点名其中某一步时，它以这句话失败。

### 移除

运行 `agent-whisker install --dry-run --remove all`，再运行 `agent-whisker install --remove all`；每一步在 Windows 上做什么，见 [移除 agent-whisker](#移除-agent-whisker)。没有向注册表、计划任务或启动文件夹写过任何东西，所以没有这类东西要撤销；`install` 也从没改过你的 `PATH`：如果是你自己把启动脚本所在目录加进去的，请自己把它去掉。数据目录和任务状态会留下，输出的最后几行为它们各给出一条 PowerShell 的 `Remove-Item` 命令；`AGENT_WHISKER_KEYSTORE` 指定的目录也会留下，删掉它就移除了保存的密钥。用 npm 安装的包用 `npm rm -g agent-whisker` 移除，输出的最后一行会给出这条命令；检出目录直接删除即可。

### 尚未验证的部分

下面这些是根据各程序的文档和源码写的，没有在 Windows 上见过它们运行。

- Claude Code、Codex、pi、Antigravity 和 dsh 一个也没有在那里启动过：各自如何启动 MCP 条目、加载它们那一份、运行钩子行，都没有见过。`claude mcp get` 的输出形状，假定和 macOS 给出的一样。
- PowerShell（Codex）和 `cmd.exe`（Antigravity）如何把钩子的输入通过标准输入传过去、用什么编码（Windows PowerShell 5.1 可能把非 ASCII 的提示词变成 `?`）；Git Bash 在 Claude Code 里是否按插件 `taskstate` 的第一行运行它；`agy` 是否接受 `install` 做的那份插件副本。Antigravity 的每一行都写着 “not verified on Windows”，它的会话从 `%USERPROFILE%\.gemini\antigravity-cli` 读取，没有人见过 `agy` 把它们放在哪里。
- Magpie 和 Herdr。
- PowerShell 按名字运行 `agent-whisker.cmd`。固定的 Node 的路径不是 ASCII 时，`.cmd` 在调用前后把控制台切到 UTF-8；这种写法只在一种代码页（936）上见过。
- 服务启动时是否真的不出现控制台窗口，以及由程序的钩子或 MCP 服务启动的服务，在那个程序结束它自己的进程树时是否还活着；下一次 `nudge` 或 MCP 服务的启动会再启动它。没有任何东西轮转 `run/service.log`。
- 密钥库：条目与其他条目一起继承的密钥目录，以及网络路径。已有的密钥目录自己的访问列表不检查，只检查每个密钥文件的。
- Git for Windows 装在上面三个位置以外的地方。

## 找出每一处出现

`grep [options] <pattern> [<path>]` 回答“这个字符串出现在哪里”，这是 `search` 做不到的：它按排名只返回最好的几段。`grep` 不经过索引，读取每份可见文档的文本（包括 PDF、docx 和保存的网页），打印每一个匹配的行，所以没有结果就说明文库里没有这个词。模式是正则表达式，加 `-F` 则是固定字符串；模式里的空格代表任意一段空白，换行也算，所以被 PDF 拆在两行的短语也找得到。大小写按智能大小写处理：模式里没有大写字母就忽略大小写；也可以用 `-i` 和 `-s` 自己决定。每份文档一个块：来源和文档 id（`read` 接受的那个），然后是它的各行，PDF 里写作 `p1:`（第几页），其他文档写作 `14:`（第几行）。最后一行统计所有匹配的行，即使 `--limit` 或 `-m` 截短了列表。`-l` 和 `-c` 列出文档或各自的行数，`-A`、`-B`、`-C` 加上下文，`--kind` 和 `--folder`（或第二个参数给出的文件夹）缩小范围。不论有没有匹配，退出码都是 0。模式后面的路径是文件系统里的一个位置（`~` 是你的主目录）：只搜文件就在那里的文档，即那个文件夹里的，或者那一个文件，当前项目的文档和你自己的文档都算；`--folder` 则按回答里显示的来源取文件夹。`-A`、`-B`、`-C` 最多 20 行。如果模式本身就是每个命令都接受的选项，比如 `--json`，就写成 `--regexp=--json`。

```text
$ agent-whisker grep "attention is all you need"
~/papers/attention.pdf  [do_3f9a…]
p1: Attention Is All You Need

~/notes/reading-list.md  [do_81c2…]
14: - Attention is all you need (Vaswani et al.)

2 lines in 2 documents (9068 searched)
```

`sessions grep [options] <pattern>` 对保留的会话做同样的事：找出文本匹配的每一个条目，模式规则相同，`-F`、`-i`、`-s`、`-w`、`-e`、`-l`、`-c`、`-m` 和 `--limit` 也相同；它读取保留的副本，而不是会话索引，所以能找到被 `sessions search` 拆成词的标识符、路径和报错信息。它接受 `sessions search` 的过滤选项（`--harness`、`--cwd-prefix`、`--project`、`--since`、`--until`、`--session`、`--parent`、`--role`），但默认搜索所有角色的条目和子代理会话，用 `--role` 或 `--no-subagents` 才缩小范围。每个会话一个块：它的 id、程序、最后一个条目的本地日期、目录和标题，然后每个匹配的条目写作 `<at>: <role>: <line>`，其中 `<at>` 就是 `sessions read --at` 接受的那个数，`<role>` 像 `sessions search` 一样注明条目的来源，例如 `user (task-notification)`。

## 导入

要提取类型化字段而不修改文档库，将 `AGENT_WHISKER_EXTRACT_URL` 设为完整的 Clairic 端点地址。可选设 `AGENT_WHISKER_EXTRACT_MODEL` 和 `AGENT_WHISKER_EXTRACT_KEY`；`AGENT_WHISKER_EXTRACT=off` 会关闭提取。例如：

```sh
agent-whisker extract invoice.pdf --pages 1,3 --fields '{"total":{"type":"number"}}' --source-only --json
agent-whisker extract --state 'Total: $12.50' --fields '{"total":{"type":"number"}}'
```

可以给一个文档库 ID，或明确选择本地 PDF、PNG、JPEG、WebP、Markdown 或文本文件。库内文本来自已存版本；远程端点仅能接收 `open` 层级的库内文档。显式路径和 `--state` 会发送到所选端点，不经过库内分级检查。用 `--url` 或 `--model` 覆盖端点或模型，用 `--reference-date` 指定相对日期的基准日。PDF 需要 `qpdf`；每次合计最多四页或张，每项最多 4 MiB，总计最多 8 MiB。启用提取后，`doctor` 会用虚构金额探测端点，不会读取库内文档。

```sh
agent-whisker ingest inventory.xlsx sales.csv
agent-whisker ingest receipt.png
agent-whisker ingest ./invoices --ocr --dry-run
agent-whisker ingest ./invoices --ocr
```

每张工作表都是一个章节，支持 `.xlsx` 和 `.xlsm`，包括隐藏的工作表。行内保留 `D2=苹果` 这样的单元格地址、原始值、已保存的公式和已有的缓存结果。常见的 Excel 日期和时间还会附上可检索的日期或时刻。在采用 1900 日期系统的工作簿里，搜 `46369` 和 `2026-12-13` 都能找到同一个日期单元格。重新导入已有工作簿即可更新。不会执行公式或宏。旧版 `.xls` 需先另存为 `.xlsx`。请将 `.csv` 和 `.tsv` 保存为 UTF-8。

PNG、JPEG、WebP、TIFF 文件单独导入时会在本机识别文字。加上 `--ocr` 后也处理目录中的图片和 PDF 里没有文字或仅有页码的页面，保留原页码。用 `--ocr` 重新导入旧 PDF 即可更新。macOS 默认通过 Apple Vision 识别图片里的简体中文和英文。引用前请核对原图。其他系统、扫描 PDF 和指定语言时使用 Tesseract。用 `tesseract --list-langs` 查看语言包。Tesseract 默认优先用 `chi_sim`，没有时用 `chi_tra`，并加入已安装的 `eng`。指定 `--ocr-lang chi_tra+eng` 会启用 OCR 并按所选语言重新识别。用 `--refresh` 可重跑所有转换。专用语言包放在 `~/.local/share/agent-whisker/tessdata/`，显式设置的 `TESSDATA_PREFIX` 优先。

`ingest <path>…` 导入指定文件，也可以遍历目录导入 Markdown、纯文本、PDF、DOCX 和表格。不带 `--scope` 时，已注册项目里的文件归入那个项目，其他文件归入用户作用域。显示为 `source` 的标示，是文件相对项目根目录或家目录的路径；在家目录之外，则是它的绝对路径。每个文件在标准输出上占一行：它的状态、文档 id 和标示：

- `added`：新文档。
- `moved`：文档的文件被移动或改了名，是通过不变的字节、只差大小写或 Unicode 规范化的文件名，或者 `--doc` 找到的。文档保留原来的 id。
- `updated`：文档有了其他变化，例如有了新版本。
- `unchanged`：什么也没写。

目录里有一个名为 `.agent-whisker-exclude` 的条目（空文件即可；从不读取它的内容）时，这个目录及其下的全部内容都会被排除。遍历目录时不进入它，并在标准错误上报告 `ingest: excluded directories skipped: <n>`（在 `--json` 中是 `excludedDirectories`）；命令行参数本身是这样的目录，或位于这样的目录之下的任何位置（经由符号链接也算）时，这个参数单独以 `Excluded` 失败。文件夹被标记之前就已导入的文档，保留已存的版本，但不再更新；用 `document remove` 把它从目录、检索和读取中去掉。

`exclude add <dir>` 在 `<dir>` 里写入这个标记，即一个空的 `.agent-whisker-exclude`（已经有了就保持不变），此后导入会跳过这个目录及其下的全部内容。加上 `--hide-ingested` 时，它还把从那里已经导入、当前可见的文档隐藏起来，与 `document remove` 的效果相同（用 `document restore` 逐个找回），并报告隐藏了几篇。`exclude remove <dir>` 删除这个标记，而且只在它是一个空的普通文件时才删，所以绝不会删掉你的文件；没有标记时它照样成功，报告 `removed: false`。它不接受 `--hide-ingested`，也不会恢复 `exclude add --hide-ingested` 隐藏的文档。两者都需要已初始化的数据目录，都接受 `--json`。错误码：`<dir>` 不存在时是 `NotFound`，不是目录时是 `NotADirectory`，标记的位置上是目录或符号链接时是 `NotAMarker`；对 `remove`，标记有内容时是 `NotEmpty`。

`ingest --dry-run` 用同样的方式遍历，但不需要存储，也什么都不导入：`--json` 给出 `dryRun: true`、`files`（每项是 `{ path, status: "ready", bytes }`，或者一个像导入时那样单独失败的参数）和 `skipped`，即遍历时跳过的每一项及其 `reason`：`hidden`、`nodeModules`、`symlink`、`excluded`、`extension` 或 `notAFile`。

标准错误上的最后一行是 `ingest: <n> added, <n> moved, <n> updated, <n> unchanged, <n> failed`。在两次导入之间既被移动又被修改的文件，会成为一个新文档；`ingest --doc <doc-id> <file>` 则把它归给原来的文档，前提是那个文档在本机上除了这个文件没有别的文件。导入从不恢复已移除的文档：它在标准错误上打印 `note: document <doc-id> is removed; restore it with: agent-whisker document restore <doc-id> --scope user`；如果是项目文档，则提示在项目内部用 `--scope project` 运行。导入如何为一个文件选定文档，见[架构页](../../docs/architecture.zh-CN.md#存储与检索)。

`document remove <doc-id>…` 把文档从 `catalog`、`search` 和 `read` 中去掉，对 agent 也一样：MCP 的 `library_read` 对它的任何版本，都像对一个不存在的文档那样回答；`read` 以 `NoSuchDocument` 失败，并给出能把它找回来的 `document restore` 命令。没有被移除的文档，旧版本仍可以用 `read --version` 读取。移除操作不会删除 `truth/blobs/` 中的提取文本和大纲、日志中的标题和路径，或原位置的源文件。`remove` 和 `restore` 可以接收多个 id，按顺序逐个设置，遇到第一个失败的就停下，它之前的已经设置好；`--json` 给出 `documents`，每个 id 一项 `{ docId, scope, deleted, changed }`。

`catalog --removed` 只读地列出当前视角里已隐藏的文档（由 `document remove` 或 `exclude add --hide-ingested` 隐藏），输出格式和分页与 `catalog` 相同，分级上限也同为 `personal`，一篇都没有时打印 `no hidden documents`；带 `--json` 时，每篇文档还多一个 `excluded: true|false`，表示它的文件是否位于带 `.agent-whisker-exclude` 标记的目录之下。`search --json` 的结果里附带 `avoided: { removed, excluded }`：在这次检索的视角和筛选条件（当前项目与用户作用域、分级上限 `personal`、`--kind`、`--folder`）之内有多少篇已隐藏的文档。已隐藏的文档根本不在索引里，所以这是这次检索看不到的文档数，并不说明其中有没有本来会匹配的。源文件位于带标记目录之下的计入 `excluded`，其余的计入 `removed`。`search` 的文本输出和 MCP 工具的回答都不变。

不给 `--kind` 时，文档的种类根据它的来源和提取出的文本推断，不用任何模型；给了 `--kind` 就总以它为准。front matter 里的一行 `kind: note|paper|web|skill` 直接给出种类；名为 `SKILL.md` 的文件是 `skill`；front matter 里的 `url:` 或 `source:` 是 HTTP(S) 网址时，是 `web`。前 128,000 个字符里有一个位于行首的 `Abstract` 或 `摘要` 标题，并且还有一个标志时，是 `paper`：最后 64,000 个字符里有 `References`、`Bibliography` 或 `参考文献` 标题，或者前 128,000 个字符里有 arXiv 编号或 DOI（PDF 里字母分开的 `A b s t r a c t` 只有在同时有 arXiv 编号或 DOI 时才算）。其余的都是 `note`。文档保留导入时得到的种类：`agent-whisker index reclassify-kinds` 在维护屏障下、以追加普通事件的方式重新判定每个 `note`，之后运行 `agent-whisker index` 让索引跟上。

## 决策记录

`evidence extract` 刷新本地文档和会话索引。`evidence inspect <topic>` 显示文档记录和回读命令。`evidence record` 需要版本和原文引文。`evidence extract --model` 可添加模型提案。用 `index status` 查看从文档提取的记录数，用 `doctor` 检查模型配置。示例和隐私控制见[决策历史与证据](../../docs/epistemic-retrieval.zh-CN.md)。

## 项目

`project add [<dir>]` 把一个目录注册为项目；不给目录时，注册包含工作目录的仓库的根目录，不在仓库里就注册工作目录本身。在那个目录下导入的文档归入项目的作用域，在其中运行的 `catalog`、`search` 和 `read` 能看到它们。`project show` 给出工作目录所属的项目，`project remove|restore <project-id>` 注销或恢复一个项目，不动它的文档。

项目通过它在本机上的路径找到。注册之后目录改了名或移动了，或者项目在另一台机器上位于不同的路径时，把项目当前的目录告诉它：

```sh
agent-whisker project list                                 # 找到项目 id
agent-whisker project path list PROJECT_ID                 # 它在本机的路径；带“(stale: …)”的路径现在已没有对应的目录
agent-whisker project path add PROJECT_ID ~/work/research  # 或者不带路径，在该目录里运行
agent-whisker project path remove PROJECT_ID /Users/me/old/research  # 与 path list 打印的完全一致
```

之后，从新目录能看到项目的文档，在那里导入的文件归入这个项目；在同一相对路径下再次导入的文件保留原来的文档 id。旧路径不再能找到项目，但只要它还在列表里，`sessions search --project` 仍会选中在那里运行过的会话。路径按机器记录，所以要在项目所在的每台机器上运行 `path add`。

`path add` 需要一个已存在的目录；在仓库里，它必须是仓库的根目录。它拒绝路径或仓库属于另一个项目的目录，也拒绝位于同一项目另一条路径之内、或者包含那条路径的目录，因为两者下相同相对路径的文件会变成同一个文档。所以 `path add` 无法修复注册在错误层级上的项目，例如本该是 `…/thesis`，却注册成了 `…/thesis/chapters`：用 `project remove` 注销它，再在正确的目录里运行 `project add`，这会注册一个新项目。在旧注册下导入的文档留在已注销的项目里，在 `project restore` 之前看不到；在新项目下重新导入这些文件。这个目录是一个仓库、而它的远程仓库没有被任何项目认领时，它会警告：以后注册的另一个克隆会成为一个单独的项目；在该目录里运行 `project add` 会为这个项目认领这个远程仓库。

`path remove PROJECT_ID DIR` 删除本机的一条路径，例如一条过期的路径或误加的目录。路径要与 `path list` 打印的完全一致；目录不必存在，列表里没有的路径会被拒绝。其他机器上的路径不变。可以删除项目在本机的最后一条路径，但会警告：此后在本机上只有它的 git 别名（如果有的话）还能找到这个项目；`path add` 可以把路径加回来。无论项目有哪些路径，它的文档都留在项目里。

在项目能从其目录被找到之前就已导入的文档，被放进了用户作用域，会一直留在那里；用 `document remove <doc-id> --scope user` 删除它们，再重新导入。

## 忘记一个会话

`sessions forget <session>` 删除一个留存的会话（用它的 id 或它所属程序自己的 id 指定），连同存储关联到它的子代理会话，并说明一起删了几个（`--json` 在 `subagents` 下列出它们）。删除的页面会被覆写，会话索引会去掉这个会话的词重写一遍，历史很长时这要一秒或更久；之后两个会话数据库及其预写日志里都不再有这段文本。检索和读取回答 `NoSuchSession`，同步也不再收它，它的文件移到别的目录也一样。`--undo` 撤销一次忘记：撤回这个会话、它在其他路径上的副本，以及在 Claude Code 里与它共用 id 的子代理会话；下一次同步会收回文件仍在的那些。别的程序的子代理会话要用它自己的 id 撤回。忘记只作用于这个数据目录：不涉及它的备份（例如 Time Machine 的副本），也不涉及程序自己的会话文件。

## 等待另一个会话

`sessions wait` 供评审或编排其他会话的 agent 使用。它作为 agent 宿主的后台命令运行，命令结束时宿主会唤醒 agent；Claude Code 和 Antigravity 都会这样做。pi 没有后台命令，由 pi 包的工具 `agent_whisker_wait` 来运行它，并在它结束时用它输出的那一行开始一次运行（见 [pi 扩展指南](../pi-extension/README.zh-CN.md#它做什么)）。

```sh
agent-whisker sessions wait <session> [--from <n>] [--quiet <seconds>] [--timeout <seconds>]
agent-whisker sessions wait --new [--harness <name>] [--timeout <seconds>]
```

- `<session>` 与 `session_read` 接受的相同。会话的条目数超过 `--from`（默认是等待开始时存储为它列出的条目数）时，等待结束；带 `--quiet` 时，则在它的源文件那么多秒没有变化时结束。它直接跟踪源文件，每秒检查一次。
- `--new` 在 `session_search` 以 `project: true` 使用的范围里出现一个新的主会话（给了 `--harness` 时限于那个程序）、且它的第一个条目最多比等待开始时早 60 秒时结束。它读取存储的会话列表，而只有后台服务会更新这个列表，所以后台服务没有运行时，它立即失败。
- `--timeout` 默认 600 秒，最多 7,200 秒。

结束时它在标准输出上打印一行：哪个会话、有什么变化，以及读取它的 `session_read` 调用。一个虚构的例子：

```text
agent-whisker: the Codex session "Review the uploader's retry change" has 3 new entries (40 → 43); session_read {"session":"codex-0123456789abcdef","from":40} reads them.
```

退出码：等待的事情发生了是 0；超时是 124（同时打印一行说明）；无法判断时是 1（没有这个会话、没有会话索引、找不到或丢失了会话的文件，或者 `--new` 时后台服务没有运行）；用法错误是 2；没有数据目录是 3；被 SIGINT 或 SIGTERM 结束时是 130 或 143。`--json` 改为打印一个对象，其中 `result` 是 `entries`、`quiet`、`new` 或 `timeout`。等待从不同步、不刷新会话、不提醒后台服务，也不写任何文件；收到信号时立即结束。

## 终端界面

`agent-whisker tui [--page tasks|library|sessions|agents|doctor] [query…]` 在一个终端界面里呈现任务状态、文档库、会话、各 agent 程序的接入情况和 `doctor`。它除了 Node 不依赖任何东西。它需要交互式终端：标准输入和标准输出都是 TTY，且 `TERM` 不是 `dumb`；否则以退出码 1 退出，报 `error: NotATerminal: …`，标准输出上什么也不写。

```sh
agent-whisker tui
agent-whisker tui upload retry
agent-whisker tui --page library   # 从另一个页签开始
alias awt='agent-whisker tui'      # 你自己的 shell 别名；CLI 没有内建别名
```

按 `/` 一次搜索资料和会话。在资料页或会话页打开搜索时，默认只查本页类别。输入时启用 `--no-rerank` 和 `--no-semantic`。配置了模型后，可按 `Ctrl+R` 对当前资料查询使用模型，之后修改关键词会恢复本地检索。`Ctrl+U` 删除光标前的内容。结果按文档合并，另列已隐藏或已排除的数量（`avoided`）。

它显示的内容都来自在进程内调用的 CLI 自己的命令（带 `--json`），以及 `taskstate … --json`。每次调用都是打开存储、用完即关，所以界面在等待按键时不持有 `store.lock`，`index repair` 可以同时运行。每 2 秒（5 分钟没有按键之后改为每 10 秒），它只比较存储文件的文件戳，不加锁（见 [core](../core/README.zh-CN.md) 的 `storeStamp`），有变化时才重新加载。Agent 页和「模型与诊断」页仅提示当前需要的一步，如 `init`、`ingest` 或 `install`。

### 页签

- `1` Tasks：`taskstate` 记录的任务。每条期望有三列：基线、证据、结论，用形状标出：`◆` 达标或通过，`◇` 待复核或缺红灯基线，`⊘` 已失效，`✕` 未达标。已过期的结论会标出来，自审也会：写结论的会话，正是记录其所依据的运行的那个会话。声明只作为 agent 对自己工作的自述显示，从不算作证据。缺口的建议命令只以文本显示，从不运行。
- `2` 资料。顶部显示可见与隐藏数量，以及仅本机处理的 `◎` `personal` 和允许云端处理的 `◯` `open` 数量。用左右方向键切换分类。
- `3` Sessions：五个 agent 程序的会话，可按程序筛选，可全文检索；源文件已删除、但留存副本还在的会话带有标记；还有全屏阅读器，以及与 Tasks 之间的互相跳转。
- `4` Agents：五个程序各自的接入状态，以及 `install --dry-run` 的预览。它只预览，从不应用。
- `5` Models & doctor：模型路径 Decide、Extract 和 Embed，`pdftotext`、`qpdf`、`pandoc`、Python、`tesseract` 和 `pdftoppm` 是否可用，以及 `D`：运行一次 `doctor`。

### 键位

| 键 | 作用 |
| --- | --- |
| `1`–`5` | 切换页签 |
| `/` 或 `Ctrl+K` | 输入时只查本地。`Tab` 切换范围，`Enter` 打开命中位置，`Esc` 返回原结果。 |
| `j`/`k`、方向键 | 移动 |
| `g`/`G` | 首项、末项 |
| `Enter`、`Esc` | 进入、返回 |
| `Tab` | 宽屏时切换栏 |
| `r` | 刷新 |
| `?` | 帮助 |
| `q` | 退出 |
| `Ctrl+C` | 在任何一层立即退出 |
| `Ctrl+Z` | 挂起 |

底栏只放常用键。按 `?` 查看当前页的全部操作，内容较长时用上下键翻看。

### 写操作与确认条

每个写操作都先在底部的确认条上询问，确认条上显示的 `$ …` 命令就是实际执行的 argv。

- Tasks，`H`：交接任务，`taskstate hold <T>`。
- Tasks，`P`：暂挂或恢复任务，`taskstate park <T>` 或 `taskstate unpark <T>`。
- Tasks，`C`：结案，`taskstate close <T>`。只有 `y` 算确认；`Enter` 无效。
- Library，`x`：隐藏或恢复一篇文档，`agent-whisker document remove <doc-id> --scope user|project` 或 `agent-whisker document restore <doc-id> --scope user|project`，范围取文档自己的。
- Library，`u`：撤销上一次写操作。
- Library，`E`：排除一个目录，`agent-whisker exclude add <dir> [--hide-ingested]`；空格键切换是否同时隐藏其中已导入的文档。
- 在资料页按 `A` 输入文件或目录。按 `p` 仅在本机处理（`personal`），或按 `o` 允许云端处理（`open`）。导入目录或 PDF 时，空格切换 `--ocr`，单张图片自动识别。按 `Enter` 确认 `agent-whisker ingest <path> --tier <tier>`。导入后查看写入数和失败数。

界面从不运行 `taskstate run`、`conclude`、`expect` 或 `gap`。退出时，它把本次执行过的写操作连同各自的等价命令打印到标准错误，作为审计记录。

### 终端与配色

- 宽度在 100 列及以上时，列表与详情左右并排。40 到 99 列时（设计基准为 57 列，适合手机或分屏），一次只显示一栏，用 `Enter` 和 `Esc` 在页面栈里前进后退。小于 40×12 时，屏幕只提示终端太小。
- 配色只用 16 色前景 31、32 和 33，加上粗体、dim 和反色；`NO_COLOR` 关闭配色。非 UTF-8 语言环境下，或设置了 `AGENT_WHISKER_TUI_ASCII=1` 时，符号改用 ASCII。
- East Asian Ambiguous 字符的宽度在启动时用 `\x1b[6n` 实测；`AGENT_WHISKER_TUI_AMBIGUOUS=wide` 或 `narrow` 可以直接指定。
- `AGENT_WHISKER_LANG=en` 或 `zh-CN` 选择界面语言；不设置时看 `LC_ALL`、`LC_MESSAGES` 和 `LANG` 中第一个有值的，默认是英文。
- 会话正文等不可信文本里的控制字符一律显示为 `?`，这样文本无法向终端发送转义序列。界面不开启鼠标捕获。

## 实现

`src/main.ts` 用系统 Host 调用 `runCli`。`src/commands/index.ts` 注册各个命令；`index` 命令在 `index-command.ts` 里。共用的解析和诊断代码在 `src/command.ts`，存储访问在 `src/store-access.ts`，密钥库（重排密钥）在 `src/keystore.ts`。终端界面在 `src/tui/`，只通过 CLI 的命令和 `taskstate` 读取数据（见[终端界面](#终端界面)）。CLI 依赖 core、MCP 和 service。
