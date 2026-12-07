# 1. 问题基线与当前实施状态（improve-3：session-scratch 白板防失忆、并行交接与活动态指针）

> 时间口径：分析基线为 `main@946e5adb`（2026-12-07），代码路径除注明外均相对 `packages/ohbaby-agent/src/`。

---

## 1.1 问题陈述

1. **压缩后模型看不见 `scratch/` 已有文件**：`services/reminder/environment.ts:40` 只提供一行 `Session scratch directory: <abs path>`，多轮压缩后模型忘记白板里已有的交接产物与调研笔记。
2. **现有目录遍历没有 I/O 上限，且 `scratchIsWorkingDirectory` 可缺省**：`services/session-storage.ts:204-293` 的 `forEachSessionFile()` 和 `listSessionFiles()` 全量 `fs.readdir()` 递归并逐层 `lstat`/`realpath` 后才排序。万文件目录或无 workspace（`scratch === cwd`）下直接切片会卡死 I/O；且 `ReminderContext.scratchIsWorkingDirectory` 可缺省（`services/reminder/environment.ts:15-26`、`agents/subagent-host.ts:1909-1912`）。
3. **空目录/全空闲首轮无法靠 `previousKey` 跨轮去重，且 `todo.ts` 与 `goal.ts` 压缩 ID 语义不同**：
   - `services/reminder/index.ts:80-90,121-147` 仅从可见、非空的 reminder part 提取 `latest` 作为 `previousKey`，且当前 `ReminderContext`（`L20-36`）未透传 `signal?: AbortSignal`。
   - `services/reminder/goal.ts:11-29` 读取 `context.history` 的 active 摘要 ID，而 `services/reminder/todo.ts:50-65,144` 读取含 retired part 的 `context.fullHistory`，两者语义不同、不能强行合二为一。
   - `services/session/archive.ts:198-228` 删除整棵会话树；若新增 `app_state` 凭据，必须按树内所有 session 精确清理。
4. **并行子代理 `executionId` 透传链横跨 12 个文件尚未打通**：`adapters/ui-runtime/composition.ts:767` 的 `executionId` 仅在工具调度时可见（晚于子代理首次模型请求）；要让首轮模型请求拿到 `handoffs/<safeExecId>/`，必须贯通 `agents/subagent-host.ts:1894` → `core/agents/types.ts:25-61,186-208`（`AgentRunInput` 等）→ `core/agents/instance.ts:28-53` → `core/agents/runner.ts:196-240` → `runtime/run-manager/types.ts:34-59,106-128`（含 `RunContext`）→ `runtime/run-manager/manager.ts:500-528` → `runtime/run-manager/worker.ts:260-324` → `core/lifecycle/types.ts:66-91` → `core/lifecycle/lifecycle.ts:700-731` → `core/context/types.ts` → `core/context/context-manager.ts:1876-1901` → `services/reminder/environment.ts`。
5. **后台子代理与 shell 作业账本的异步/归属契约差异**：
   - `agents/subagents/execution-store.ts:50-75,131-143,363-369` 同时有 InMemory 与 Database 两套实现，均无带状态过滤的查询方法（主代理 `requesterScopeId` 为字面量 `'primary'`）。
   - `shell-jobs/store.ts:300,907-913` 的 `listUnsettled` 按 `root_session_id` 查整棵树，直接调用会串兄弟 scope 与 side chat；正确作用域接口是 `shell-jobs/registry.ts:800-839` 的 `registry.list(sessionId, { includeFinished: false }, contextScopeId)`（不传 `statuses` 经 `shell-jobs/query.ts:59-70,134-140,218-222` 一次返回同 scope 的 `running` + 未结清终态清理项）配合 `pendingStartCount`（`registry.ts:815-838`）。
6. **`escapeReminderValue` 不转义换行与控制字符**：`core/message/origin.ts:42-51` 仅转义 `&`、`<`、`>`。

---

## 1.2 已确认的产品/技术分界

依据 [00-discussion.md](./00-discussion.md)：
- 保持 `session-scratch` 共享目录与右侧 Files 面板直觉，不做独立笔记工具或强制写锁。
- 仅抽出 `latestActiveCompactionId` 供 `goal.ts` 与两新 provider 共用，`todo.ts` 保持原样；空采样凭据落 `app_state` 且严格区分完整空/部分失败/中止三态，按实际可见投影判定锚点存活。
- 提示词与新提醒文案由主代理（Neon）遵循 `humanizer` 原则亲自撰写；并行写交接验收用 `generic` 子代理，只读校验用 `explore` 子代理。

---

## 1.3 SWE 原则审视摘要

- **边界诚实与作用域隔离**：绝不混用按 `root_session_id` 查树的 `listUnsettled` 与单 scope 任务查询；绝不强行合并 `todo.ts`（`fullHistory`）与 `goal.ts`（`history`）的压缩 ID 语义。
- **端到端链条显式化**：完整列出 `executionId` 从 `subagent-host.ts` 到 `environment.ts` 的全部中间类型与构参点，确保首轮模型请求零漏传。
