# 文档检索评估

[English](README.md) · 简体中文

在仓库根目录运行。[测量脚本](../../scripts/bench-native.py)会使用临时目录，导入测试资料，再调用原生 stdio MCP 服务。Unix 上还会启动独立的采集进程。脚本不读取用户的资料库。

```sh
cargo build --release --locked
python3 -I -B scripts/bench-native.py --library-only
python3 -I -B scripts/bench-native.py --chinese-logs
```

## 固定文档集

[七份文档](corpus/)于 2026-11-23 从项目规格复制，请保持原样。[题目文件](questions.jsonl)包含 61 道题和 66 处证据，均在原始评估运行前写好。每处证据指定一个来源及其中唯一出现的字符串。一题有多处证据时，命中任意一处即可。

| 语言 | 关键词 | 问句 | 总数 |
| --- | ---: | ---: | ---: |
| 中文 | 16 | 14 | 30 |
| 混排 | 6 | 7 | 13 |
| 英文 | 14 | 4 | 18 |

- `passages` 衡量 `library_search` 返回的片段是否与正确文件中的目标字节范围重合。按首位、前三、前八累计命中数。`mrr8` 是排名倒数的平均值，未命中按零计。
- `visible_evidence` 分别用默认参数调用 `library_search` 和 `retrieve`，要求实际可见引文包含正确来源中的完整目标字符串。所有 `retrieve` 文档引文都须与原文件的 UTF-8 字节范围一致。`mean_bytes` 只计算一份紧凑 JSON 回复。
- [baseline.json](baseline.json) 保存归档 Node 版的段落命中结果。[原始说明](../../archive/node-0.3/evals/library/README.md)仅适用于旧版。当前结果见[原生版测量](../../docs/native.zh-CN.md#一次返回能回答多少问题)。

## 会话与计时

不加 `--library-only` 时，脚本还会导入 [24 组合成中文及混排题](../dialogue/zh.jsonl)。每条答案和干扰项各占一个独立会话。脚本核对会话编号、偏移和带引号的原文。`forbidden` 统计明确排除却被返回的干扰项。每题回复预算为 1,536 字节。

计时默认生成 250 份英文日志。加 `--chinese-logs` 可另建一份中文测试库。每份日志有 400 条记录。主题首轮和重复查询共用同一条连接。结果只描述这些测试数据，会随硬件和缓存状态变化。
