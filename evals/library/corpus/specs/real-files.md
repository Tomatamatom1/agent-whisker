# 真实文件进得来

用户可以把整个目录交给 `agent-store ingest`，导入其中的 PDF、DOCX 和 Markdown。agent 可用 `search` 查找段落，也可按文件名或文档标题查找原文。

## 开工前的三个问题

1. **用户能做到什么：** 见上。
2. **原始验收语料**（2026-11-19 的只读测量）：
   - 共 907 个文件：846 个 PDF（2.06 GB，46 435 页），23 个 Markdown，4 个 DOCX，其余是 JSON、CSV、RIS 和 Python 文件。
   - 846 个 PDF 全部有文字层：`pdftotext`（poppler 26.03.0）零失败，共 126.7 MB 文本，总用时 99 秒 CPU，最慢的一个 2 秒，最大的抽取文本 2.4 MB。
   - 661 个带书签目录，185 个没有。839 个的换页符个数等于页数。
   - 最大的 PDF 42.6 MB，在现有的 64 MiB 上限之内。
   - 验收环境提供 `pdftotext`、`qpdf` 和 `pandoc`。
3. **对着的失败：** 外部程序不在或者跑失败；一个 PDF 没有文字层；输出超过上限或超时；一批里一个文件失败不能拖垮别的；同一个文件再入一次不能产生新版本。

## 做什么

### 文档种类

1. **用户能做到什么：** 默认导入论文后，`catalog --kind paper` 和 `search --kind paper` 能找到；旧 note 不用原始文件也能修复。
2. **实际入口：** Mac 上已安装的 CLI（Node 26.13.1），走 ingest → core ingestFile → doc.put → reducer → catalog/search。真实验收只检查留存文本的结构信号和分类，不输出正文；回归测试使用合成资料。
3. **已发生的失败：** CLI 把省略的 `--kind` 填成 note，core 也把省略的 docKind 填成 note；抽取器只选文本格式、不推断内容种类。重建派生库仍会重放这些 note，不能修复事实里的错误标签。PDF 抽取把摘要标题拆成字母时，即使有学术标识也会漏分。

显式 `--kind` / `docKind` 优先。省略时使用同一套无模型、确定性的启发式：

- 文本开头 YAML 风格 frontmatter 的单行 `kind: note|paper|web|skill` 声明优先（支持简单引号，不是完整 YAML 解析器）。
- 来源 basename 是 `SKILL.md` → skill；来源是 HTTP(S) URL、或 frontmatter 的 `url:` / `source:` 是 HTTP(S) URL → web。
- 前 128,000 字符有行首 Abstract / 摘要标题，并且至少有一个佐证，才判为 paper：末 64,000 字符有行首 References / Bibliography / 参考文献标题，或前 128,000 字符有 arXiv 标识 / DOI。支持 Markdown 标题、数字节号，英文不分大小写。
- PDF 抽取将行首英文 Abstract 的字母用空格或制表符拆开时，要求前 128,000 字符同时有 arXiv 标识或 DOI；换页后的行首也算。
- 其余 → note；PDF 本身不意味着论文，题名中的模型名称不参与规则。缺少结构标志的论文可能仍是 note，可用显式种类覆盖。

合成回归用例 `PDF kind inference and reclassification recognize a letter-spaced abstract with a scholarly ID` 验证新入库、旧 note 重判和无标识的对照。

#### 修复旧库（owner 在 Mac 手工运行）

先由部署流程把**带本修复的提交**部署到 `~/.local/share/agent-store/app` 并按原流程重启旧进程；仅合并 main 不等于部署。写真实库前先停服务，整份备份数据目录。使用已安装的 Node 26.13.1 启动包装：

```sh
agent-store version
agent-store index reclassify-kinds --json
agent-store index --json
agent-store catalog --kind paper --limit 20
agent-store search "example paper title" --kind paper --no-rerank
```

默认目标为 `~/.agent-store`；自定义库须在上述命令前统一设置 `export AGENT_STORE_HOME="/absolute/path/to/store"`。不要只删 derived 或运行 index --rebuild：旧 doc.put 中的 note 仍在。

`reclassify-kinds` 不先开共享句柄，而是经现有 `withMaintenance` 建维护请求、等待排他屏障（最多 30 秒）；其他句柄让路，之后正常重新打开。旧进程未让路时安全超时，勿手工删锁。遗留 PENDING.json 继续拒绝。它重放状态，然后检查所有作用域和级别中当前为 note 的记录（包括已隐藏的），从当前版本的留存文本 blob 推断，不需要源目录、PDF 转换器或网络。输出 `{checked, changed}`。

磁盘变化：临时维护请求文件在结束时删除；derived/state.db 可被追平；truth/journal.db 在一个事务中为真正变化的文档**追加**普通 doc.put（保留来源和标题，只换 docKind），正常更新链头、时钟及 SQLite WAL。旧事件的正文、哈希和顺序不改；文档 ID、版本、文本、大纲、原文件 blob、meta、隐藏标志及会话库不变。不写 PENDING.json，不改磁盘格式。任何 blob 缺失/损坏或追加错误都会回滚本批事件，修好问题后重跑；成功后重跑不会重复追加。第二个 index 命令从新事件更新 derived/state.db 和 derived/index.db，后续删掉 derived 也能恢复修正。

旧日志没有记录种类是显式还是缺省，故此**人工选择**会重判所有旧 note（包括显式 note），不碰已是 paper/web/skill 的文档；若有刻意标成 note 的学术文档，可修复后再显式 ingest --kind note。启发式结果不是全库人工准确率承诺，未在真实 880 份资料或 Mac 上验收。

### 一、转换器

非文本的文件先由一个外部程序转成文本，再走现有的入库。转换器的结果只有两种样子，所有格式都落到其中一种：

| 样子 | 含义 | 大纲怎么来 |
| --- | --- | --- |
| `{ extractor, markdown }` | 外部程序给的就是 Markdown | 照 `markdown@1` 的规则从文本里扫出来 |
| `{ extractor, text, sections }` | 纯文本，加上转换器自己知道的章节 | 直接用 `sections`，不扫文本 |

`sections` 的每一项是 `{ level, title, start }`：`level` 1 到 6，`start` 是这一节在抽取文本（UTF-8）里的字节偏移。`end` 照现有大纲的规则算。大纲的格式（`format: 1`）、三个 blob、`doc.version` 的载荷都不变；变的只是抽取器名多了几个取值。

这一次做两个：

- **PDF，抽取器名 `pdf-poppler@1`。**
  - 正文：`pdftotext -enc UTF-8 <路径> -`，不加 `-layout`（要的是阅读顺序，不是版面）。输出照现有抽取文本的规则处理（去一个 BOM、统一换行）。页与页之间的换页符 `\f` 原样留在抽取文本里：某个偏移在第几页，就是它前面有几个 `\f` 再加一，以后要显示页码不用重抽。
  - 章节：`qpdf --json --json-key=outlines <路径>` 读书签。每个书签一节：`level` 是它的嵌套深度（超过 6 记 6），`title` 是书签的标题，`start` 是它指向的那一页里第一处和标题对得上的行的行首（比较前把连续的空白压成一个空格、不分大小写）；那一页里找不到，就是那一页的开头。没有书签、`qpdf` 不在或失败：`sections` 为空，文件照样入库。
  - 抽取文本去掉空白之后是空的：这个文件失败，错误码 `NoTextLayer`，说明里写它需要 OCR。不把一个搜不到任何东西的文档放进库里。
- **docx，抽取器名 `docx-pandoc@1`。** `pandoc -f docx -t gfm <路径>`，结果是 Markdown 那种样子。

共同的规则：

- 外部程序经 `Host.run` 跑，每次给期限（120 秒）。超时、退出码不是 0、输出超过 `Host.run` 的上限：这个文件失败，错误码 `ConvertFailed`，说明里有程序名和原因。输出超限时不截断。
- 外部程序不在：错误码 `NotAvailable`，说明里写缺哪个程序。
- 原文的字节照旧存成 blob，64 MiB 的上限不动。
- 没有 `--title` 时，转换来的文档的标题是文件名去掉扩展名。PDF 自带的元数据标题不用（常常是 `Microsoft Word - xxx.docx`），书签里的第一个一级标题也不用（常常是 `Cover`、`Contents`）。
- 转换器放在 `core` 里，经 `Host` 碰外部环境，这样命令行和以后的采集目录、MCP 的 `ingest` 用的是同一份。`store.ingestFile` 怎么接转换的结果由实现定，但 `.md`、`.txt` 的行为和产生的字节不能变。

### 二、`ingest` 命令

- 目录展开时，`.pdf` 和 `.docx` 和现有的三个扩展名一样收。
- 目录里别的扩展名不算失败：跳过，最后在标准错误写一行，按扩展名列出各跳过了几个。`--json` 里是 `skippedByExtension`。
- 最后在标准错误写一行总数：added、updated、unchanged、failed 各几个。
- 一个文件转换失败只是这一个失败（和 `UnsupportedFormat`、`NotUtf8` 一样），不停下整批。

### 三、`doctor`

多一行 `convert`：`pdftotext`、`qpdf`、`pandoc` 各自在不在、什么版本。缺 `pdftotext` 或 `pandoc` 是 `warn`（对应的格式入不了），缺 `qpdf` 是 `warn`（PDF 没有章节）。

### 四、标题和文件名进索引

现在用文件名或标题去搜，那份文档未必排在前面：纯文本文档没有标题层级，来源路径没有进索引。要做到：

- 文档标题和来源路径的最后一段（去掉扩展名）都搜得到。
- 只改 `derived/index.db`：改索引的修订号，让已有的索引自动重建。不动 `truth/`。
- 怎么存、怎么计分由实现定，下面的完成标准是界限。

## 不做

每一项后面写着什么情况出现了再做。

| 不做 | 什么时候做 |
| --- | --- |
| OCR、图片 | 入库时出现 `NoTextLayer` 的文件，或者用户要放图片 |
| 音频、视频 | 用户要放的时候。做法已经定了方向：`ffmpeg` 取音轨，`mlx_whisper` 转写，结果是带时间戳的文本加按时间分的 `sections` |
| docling、marker 这一类重的 PDF 抽取 | 实测过了，见 `../research/2026-11-19/pdf-extractors.md`：docling 的表格和页眉页脚明显好，但会丢单独成行的公式。按文档选着用，等端到端的评测能量出「读得对不对」之后做 |
| 检索结果里显示页码 | 用户要对着原 PDF 核对的时候。`\f` 已经留着，只是派生的一列 |
| 网页 | 用户要放的时候 |
| 采集目录、自动监视文件夹 | 用户嫌手动 `ingest` 麻烦的时候 |
| 比 64 MiB 大的文件 | 第一个这样的文件出现的时候（要流式地算哈希和写 blob） |
| 记住哪些文件转换过、下次跳过 | 整个文件夹重新入一次只要一两分钟，不值得 |

## 否掉的方案

- **把 PDF 的文本当 Markdown，书签写成 `#` 行插进去。** PDF 正文里本来就有以 `#` 开头的行（教材里的代码注释），会被当成标题；转义又改了原文。所以章节由转换器直接给。
- **所有格式先转成一种带坐标的结构化 JSON（块的类型、边框、阅读顺序）。** 现在没有任何调用方用得上坐标和块类型；检索要的只有文本、章节和定位（页、时间）。重的抽取器（docling、marker、MinerU）自己就能输出 Markdown，接进来走第一种样子。原文的字节一直留着，抽取器名进版本，以后换抽取器只是多一个版本，旧引用不失效，所以这个决定以后推翻的代价很小。
- **加一个 JavaScript 的 PDF 库。** 要加依赖；poppler 已经装着，并且在这份语料上量过。

## 完成标准

测试名由实现者起，交回时列出每条标准对应哪个测试。

1. 一个带书签的 PDF 入库后：`read` 按书签的节读得出正文；抽取文本里的 `\f` 个数等于页数减一或页数；同一个文件再入一次是 `unchanged`。
2. 书签标题在目标页里对得上时，节从那一行开始；对不上时从那一页开头开始；深度超过 6 的记 6。
3. 没有书签的 PDF、`qpdf` 不在时的 PDF：入库成功，大纲没有节。
4. 没有文字层的 PDF：`NoTextLayer`，库里没有这个文档。
5. `pdftotext` 不在：`NotAvailable`；超时、退出码非 0、输出超限：`ConvertFailed`。这一个失败，同一批里别的照常。
6. PDF 正文里以 `#` 开头的行不成为节。
7. docx 入库后，Word 里的标题成为节。
8. 目录展开收 `.pdf`、`.docx`；别的扩展名被跳过并按扩展名计数；最后有总数。
9. `.md`、`.txt` 入库产生的三个 blob 和文档版本，和改动之前逐字节相同（现有测试不改就通过）。
10. `doctor` 有 `convert` 这一行，三个程序各缺一个时的输出各有测试。
11. 用「文档标题」和用「文件名去掉扩展名」各搜一次，那份文档的块排第一。测试语料里要有纯文本文档和没有书签的 PDF。
12. `pnpm run eval` 的四个总分都不低于现在的基线（recall@1 0.580，recall@3 0.753，recall@8 0.864，mrr@8 0.680）。
13. 旧的 `index.db` 打开后自动重建，不报错。

单元测试用假的 `Host.run`（喂它录下来的输出），所以 `check` 不依赖机器上装了什么。另加一组用真的 `pdftotext`、`qpdf`、`pandoc` 跑的测试，程序不在时跳过。测试用的 PDF 和 docx 放在 `tests/fixtures/`，要小（每个几十 KB 以内），自己生成，不拿用户的文件。

## 验收（主持的会话做）

把验收目录整个入库：九成五以上的文件成功，失败的每一个都列得出原因；记下用时和 `index.db` 的大小；对语料中的 PDF 各用文件名搜一次，记下排第一的比例。
