# Session Storage improve-1：现状与问题（tool-results/ 只读校验与有界白板扫描）

> 对应全局议题：[长会话记忆增强 improve-1/01](../../../problem-lists/2026-12-05-session-memory-and-recall/improve-1/01-problem-analysis-and-current-state.md) 与 [improve-3/01](../../../problem-lists/2026-12-05-session-memory-and-recall/improve-3/01-problem-analysis-and-current-state.md)。受影响的模块设计文档：`docs/services/session-storage/README.md`、`architecture.md`、`backend-implementation.md`。

---

## 1. 当前职责与结构

`packages/ohbaby-agent/src/services/session-storage.ts` 管理单会话的 `tool-results/` 写盘（`prepareToolOutputDirectory`、`writeToolOutput`、`writeToolBinaryOutput`）以及 `scratch/` 的全量列表/读取（`forEachSessionFile`、`listSessionFiles`、`readSessionFile`）。

## 2. 为什么需要优化

1. **缺少无副作用的 `tool-results/` 只读目录校验（对应 `improve-1`）**：现有 `prepareToolOutputDirectory` 会自动 `mkdir` 并 `chmod`，不适合调度器在准备期做纯只读权限判定；同时 `docs/services/session-storage/README.md:48` 对 `tool-results/` 权限的旧描述已与代码脱节。
2. **`listSessionFiles` 全树遍历无 I/O 上限（对应 `improve-3`）**：`forEachSessionFile`（`L204-259`）会递归遍历完整目录树并全量 `lstat`/`realpath`，在万文件目录或无 workspace（`scratch === cwd`）场景下不能直接用于压缩后模型提醒。
