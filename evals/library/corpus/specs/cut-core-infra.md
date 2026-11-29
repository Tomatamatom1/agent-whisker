# 裁剪无产品入口的存储工具

1. 用户仍可读写、检索文档与会话；维护更少的无入口基础设施，不引入新的用户功能。
2. 用户部署数据据本次任务为 874 文档、787 会话；部署机器未访问。当前只检查 Linux checkout、Node 26.13.1 和 pnpm 11.5.2，真实部署验收留给主持会话。
3. 删除的工具没有产品入口；本次减少维护成本，不增加假想故障的防御。旧维护操作确实可能留下 PENDING.json，必须继续拒绝打开。

删除 backup、restore、reanchor、salvage、verify 源码及专用测试、观察接口和崩溃点。不动任何表、事件编码、哈希或历史 reducer。保留恢复标记读取、派生库残留清理与重建；重建依赖现有维护屏障。打开和维护都拒绝遗留的 `PENDING.json`，不论其格式或操作名；现存工具不写、不续做、不清除标记。

以合成的 salvage/reanchor 标记检查 openStore 与 rebuildDerived 均报 RecoveryPending，事实库与标记字节不变。保留其余操作崩溃矩阵。测试断言改用测试侧 SQLite 完整性检查，不为测试保留整库校验生产代码。运行全量 check；真实部署数据未验收。

## 产品边界裁剪

删除 `agent-store review` 命令、Herdr 插件审批面板和状态 mod 的审批占位行，帮助不再列出 review，显式调用按未知命令返回用法错误。删除 `merge.ts`、Store.mergeMemory、输入类型、专用子进程与写入校验/崩溃测试及 merge 崩溃点；移除仅被它调用的 highestTier 和无生产调用的 memoryTextKey。

保留 reducers/memory.ts 的全部事件处理、memoryTextHash 与状态读取，以及表结构、编码和哈希规则。重放测试用显式输入哈希的合成旧 merge/supersede 事件替代已退役写接口，仍覆盖正常合并、低级别不可见、过期输入、人的决定和重复事件。dismiss/undismiss 的合成键只在测试侧计算。exportFeed、ingestBatch 与 redact 不动。

验收：全量 check 包含 CLI 未知命令与帮助、Herdr 状态空/正常/错误回答、历史事件收敛和重建。未部署用户机器；Herdr 原生界面视觉未验收。
