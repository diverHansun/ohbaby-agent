# Tool Scheduler improve-4：现状与问题（tool-results/ 免审批与双层 spillExempt）

> 对应全局议题：[长会话记忆增强 improve-1/01](../../../problem-lists/2026-12-05-session-memory-and-recall/improve-1/01-problem-analysis-and-current-state.md)。受影响的模块设计文档：`docs/core/tool-scheduler/architecture.md`、`docs/core/tool-scheduler/dfd-interface.md`。

---

## 1. 当前职责与结构

`core/tool-scheduler/scheduler.ts` 负责权限上下文构造（`createPermissionContext`，`L1959-2064`）、执行期环境包装（`executionEnvironmentFor`，`L2066-2087`）、`ToolExecutionContext` 构造（`executeToolWithTimeout`，`L915, L1650`）以及外层 64 KiB 安全网（`output-guard.ts` `guardToolOutput`，在 `L1795, L1826` 调用）；`tool-admission.ts:48-70` 通过 `WeakMap<Tool, ToolAdmission>` 绑定实际工具实现对象；`tools/utils/output.ts` 提供 `persistDisplayedOutput`。

## 2. 为什么需要优化

- 当前所有 `readonly` 工具访问 `<session-storage>/tool-results/` 均走 `externalRead = true`，每次都会触发 `external_directory_read` 询问。
- 权限取参（`scheduler.ts:284-291` 三字段首值）与执行取参（`file-access.ts:51-55` 单字段）不同源；`types.ts:78` 的 `resolvePath` 为同步签名，而 `readTarget()`（`file-access.ts:30-43`）遇 `ENOENT` 会回退 `resolvePath()`；`read-file-page.ts:104-118` 无 `O_NOFOLLOW` 且未绑定 containment `(dev, ino)`；父目录外部读审批可能绕过子项 `deny`。
- 缺少双层 `spillExempt` 防二次落盘；`outputFileNotice()` 需补充 `grep` + `read(offset, limit)` 指引并兼容 `tool-metadata-projection.ts:550-610` 的历史 `endsWith` 尾注识别。
