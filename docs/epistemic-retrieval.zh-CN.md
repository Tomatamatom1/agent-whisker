# 查找决定并核实出处

介绍某种方法的文章可以解释它的原理。要查团队为何拒绝它，先找当时的决定和理由。要判断后来有没有变化，再沿记录间的关系追查。

## 离线试用

文档建索引和会话同步时都会自动提取证据。已有存储时，可对已保存的笔记和会话运行以下命令。

```sh
agent-whisker evidence extract
agent-whisker search '公理设计' --no-rerank --no-semantic --json
agent-whisker search '"公理设计"' --no-rerank --json
agent-whisker sessions search '我们为什么没采用按句切块？后来有没有重新考虑？' --project --json
agent-whisker evidence inspect '按句切块' --json
```

录入下方的定义后，第一次检索可以同时找到原词、写着 `Axiomatic Design` 或 `FR-DP independence` 的英文笔记以及相关决策。第二次的双引号要求归一化后的词序连续。精确搜索原文请用 `library_grep` 或 `session_grep`。查看记录的命令列出文档中的证据，包括历史版本和提案。查留存的对话请用会话检索。

## 写一条有用的记录

下面的 Markdown 示例先定义别名，再写明暂缓的原因，最后记录复测及结论。`C1` 这样的代号需要在相关上下文中有前文可查。

```md
Concept: 公理设计 | Axiomatic Design | FR-DP independence
Concept: sentence-aware chunking | 按句切块 | C1

> [!decision]
> We deferred sentence-aware chunking C1 because it split code fences. Reconsider when hybrid search lands.

We reconsidered C1 after hybrid search landed. The retrial still split fenced blocks.
We reaffirmed the deferral of C1 because the retest damaged 9 code blocks.
```

以 `Concept:` 或 `概念：` 开头的一行可以定义本地同义词。也可在文档标题或单独一行写 `盐釉（Salt glazing）` 或 `Clay slip (陶土泥浆)`。检索从当前可见的文档学习这些词对，更新索引后旧版本不再提供别名。每个索引最多展开三轮，总共保留至多 32 个词。共用短代号不会把两个无关主题串起来。架构决策记录可使用 `# ADR-14: event sourcing` 这样的标题，附上状态、决策、理由或背景。决策表可提供日期、状态、理由和重审条件。代码围栏、空行、提案和重复路径日志不能证明团队已经作出决定。把 `taskstate show --json` 导出的单行文本存为文档后，有依据、未过期的结论会成为发现记录。通过结论须有可用的证据。提取器保留结论日期，标明自评，不会打开任务账本。

要给已有文档补充标注，请从读取结果复制完整的文档 ID、版本和一段只出现一次的原话，并设置 `DOC` 和 `VERSION`。如果原话重复出现，还须用 `--start` 指定 UTF-8 起始字节。项目文档使用 `--scope project`。

```sh
agent-whisker evidence record "$DOC" --version "$VERSION" --scope user \
  --quote 'We retired the north route because it lost packets.' \
  --kind decision --stance rejected --topic 'north route' \
  --aliases '北线|northern route' --rationale 'lost packets'
```

尚未确定的主张用 `--proposed` 标记。后来确定的记录可用 `--target` 和 `--relation` 指向同一范围内先前手工录入、已经确定的记录 ID。关系从新指向旧。重复写入完全相同的内容会返回原 ID。

| 关系 | 状态变化 |
| --- | --- |
| `supersedes`、`refines` | 旧记录被替代。 |
| `reaffirms` | 新记录延续原决定。 |
| `reconsiders` | 记下一次复审。只有触发条件不能证明已复审。 |
| `contradicts` | 冲突的生效记录标记为有争议。 |

## 核验检索结果

两个检索工具都可以返回 `evidence`。其中 `facets` 分列原词位置、概念位置和当前生效的决策 ID。`chain` 按时间顺序列出最多十条记录，`omitted` 表示省略的条数。筛选时优先保留答案、复审及当前决定，空间允许时也保留它们指向的记录。引用理由前应检查 `validity`、`stance` 和关系指向。同一范围、条件下相互矛盾的现行决定会标为有争议，直到冲突解决。决策表里的日期优先于导入时间。没有标注日期的文字使用文档版本或会话轮次的时间。

- 文档定位包含 `doc`、`version`、`from` 和已存提取文本中的 UTF-8 字节区间，左闭右开。把前三项传给 `library_read` 即可。历史版本的理由可能只出现在决策链中。
- 调用 `session_read` 时使用 `session` 和 `at`。字节区间相对于留存条目。`max_excerpt_bytes: 0` 保留定位，省略文字。
- 在已注册项目中，`session_search` 设置 `project: true` 后可以从会话中的复审追溯至项目文档。`library_search` 设置 `scope: "project"` 后的会话预览也能看到这条链。按时间、文件、会话、父会话或单个角色筛选时不跨库追溯。两边的置信标记各自针对本侧结果。

看到 `confident: false` 时需要进一步核实，但搜到的内容不会因此隐藏：命中来自普通检索，答案可能就在其中。问到决策而没有相应记录时也一样，提到该主题的段落排在最前。设有阈值的重排器认可某个段落后，疑问即告解除，但它不能代替缺失的决策记录。`partial` 会列出缺少的证据。仅由向量召回，或中英文关键词分散在不同段落的结果，只作线索。`index status` 单独统计无法读取的历史版本。`insufficient` 表示依据薄弱或冲突，`absent` 表示在本次范围内没找到匹配证据，`incomplete` 表示某个索引或来源未能完整核查。这些结果都不能证明某件事从未发生。按文档浏览时可能保留低分位置，供进一步查看。

## 可选的模型提案

本地规则无需模型。需要模型提案时，在进程环境中提供以 `/chat/completions` 结尾的 `AGENT_WHISKER_EVIDENCE_URL` 和 `AGENT_WHISKER_EVIDENCE_MODEL`，必要时再设置 `AGENT_WHISKER_EVIDENCE_KEY`。运行 `agent-whisker evidence extract --model --limit 8`。默认上限是 32 个片段。`doctor` 检查配置时不会发送文档。

远程调用要求 HTTPS，只接收 `open` 片段。显式设置 `AGENT_WHISKER_EVIDENCE_LOCAL=1` 允许在回环地址处理 `personal` 片段。会把请求转发至其他地方的代理不能启用此项。`sensitive` 文本和会话文本都不会发出。端点最多可返回八条带有种类、立场、主题和唯一原文引句的记录。这些记录均为提案。若原文已变更或响应无效，虚构的引句无法写入。

后台服务要另行设置 `AGENT_WHISKER_EVIDENCE_BACKGROUND=1`。每轮最多处理两个片段。游标会跳过已完成的工作，直到索引内容或模型配置变化。用 `service status` 查看最近一批的报告。进度按文档版本、区间、端点、模型和提示词记录。`index repair` 重放已保存的记录并重新提取本地文本，无需调用提案模型。

## 实测取舍

```sh
node scripts/eval-epistemic.ts
node --test tests/evals/epistemic.test.ts tests/core/epistemic-*.test.ts
node scripts/eval-design.ts
```

离线校准对每个通道使用 18 对正反例比较 101 个阈值，再用另外 12 对验证。本地阈值为 `0.81`。参考重排器以英文单词和相邻汉字对计算余弦相似度。全部分数在单位区间内时，默认阈值为 `0.50`。其他量表需要用 `AGENT_WHISKER_RERANK_THRESHOLD` 指定数值门槛。合成的 32 维嵌入模型以 `0.10` 为探索线索的下限。本地和重排阈值取最优网格点的中位值。纯向量探索则取最严格的最优值。

在留出样本上，本地规则无误判，参考重排器单独使用时误收一个近似反例，嵌入模型单独使用时误收两个。这些数字来自合成样本。实际部署的重排器应按自己的分数分布，用标注样本和[离线评测工具](../evals/content/README.zh-CN.md)校准。高难度测试另行覆盖文档和会话各 210 个干扰项、过度自信的模拟重排器、原文恢复、隐私边界和库内无答案的情形。
