# Context improve-10：现状与问题（跨压缩文件轨迹与白板/活动态恢复）

> 对应全局议题：[长会话记忆增强 improve-2/01](../../../problem-lists/2026-12-05-session-memory-and-recall/improve-2/01-problem-analysis-and-current-state.md) 与 [improve-3/01](../../../problem-lists/2026-12-05-session-memory-and-recall/improve-3/01-problem-analysis-and-current-state.md)。受影响的模块设计文档：`docs/core/context/architecture.md`、`data-model.md`。

---

## 1. 当前职责与结构

`core/context/file-ops.ts` 与 `core/context/context-manager.ts` 在压缩时提取 `<read-files>` / `<modified-files>` 并提交 `context-summary`；`services/reminder/` 在上下文组装阶段按 `REMINDER_ORDER` 注入快照/事件提醒（`main@946e5adb` 已引入按 `latestCompactionId` 触发的 `services/reminder/goal.ts`）。

## 2. 为什么需要优化

1. **文件轨迹断层与失真（对应 `improve-2`）**：`file-ops.ts` 不继承上一代摘要的文件轨迹、未检查 `completed` 与 `dry_run`、未做 `read \ modified` 扣除、无 recency 排序与条数/字节上限，也未接纳 `bash` `simpleReadPath` 精准只读元数据。
2. **压缩后白板与未完成后台任务失忆（对应 `improve-3`）**：`environment.ts` 只给一行 `scratch` 路径，压缩后既不告知白板已有交接文件，也不提供运行中子代理或未结清后台 shell job 的压缩态状态指针；同时子代理缺少宿主分配的 `handoffs/<executionId>/` 前缀。
