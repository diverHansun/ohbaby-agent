# Goals improve-6：改动规格说明（压缩后目标补回）

> 本页与 [Goal 模式优化 improve-1/02](../../problem-lists/2026-12-03-goal-mode-optimization/improve-1/02-optimization-plan-and-change-scope.md) 严格对齐，是其在 `goals` 与相邻上下文/提醒/唤醒边界上的模块级投影。

---

## 1. 目标结构与依赖方向

本批不新增注入子系统、不改 `GoalStore` 状态机与持久化 schema、不改正常续跑通道；仅沿既有依赖方向新增一条压缩恢复链路，并统一子代理唤醒的 Goal 传递通道：

```text
adapters/ui-runtime/composition.ts (装配根)
  ├── 依赖 goals/service.ts  -> GoalService.activeGoalForRun(sessionId, runId?) [同步只读]
  └── 注册 services/reminder/goal.ts -> createGoalReminderProvider(getActiveGoalForRun)
        └── 依赖 goals/injection.ts -> renderGoalUntrustedDataTags / renderGoalCompactionReminder [纯函数]

adapters/ui-inprocess/subagent-wakeup.ts
  └── 复用 adapters/ui-runtime/runtime-opening.ts 既有 goalReminder -> 写入独立 goal-reminder:<runId>
```

- `services/reminder/goal.ts` **不直接依赖 `GoalService` 实现类**，只接收 `(sessionId, runId) => GoalSnapshot | undefined` 同步回调；
- `goals` 模块仍**不依赖** `core/context` 或 `services/reminder`，保持原有内聚与依赖方向。

---

## 2. 具体改动点（文件与符号）

### 2.1 `packages/ohbaby-agent/src/goals/injection.ts` & `index.ts`
- 拆出并导出 `renderGoalUntrustedDataTags(snapshot: GoalSnapshot): string`：仅对值执行 `escapeUntrustedText`（不转义外层标签），渲染 `<untrusted_objective>...</untrusted_objective>` 与可选 `<untrusted_completion_criterion>...</untrusted_completion_criterion>`；`untrustedBlock` 内部复用它，确保渲染、落盘回读（`renderReminderText` 不做二次转义）与可见性检测 100% 一致；
- 新增并导出 `renderGoalCompactionReminder(snapshot: GoalSnapshot): string`：输出精简补回正文（一句压缩后目标恢复说明 + `untrustedBlock(snapshot)` + `budgetLines(snapshot.budget)`）。**不包含** `Progress … elapsed` 动态计时行，**不重复** `GOAL_CONTINUATION_CORE`。

### 2.2 `packages/ohbaby-agent/src/goals/service.ts`
- 新增同步只读方法 `activeGoalForRun(sessionId: string, runId?: string): GoalSnapshot | undefined`：
  - 若 `!runId` 直接短路返回 `undefined`；
  - 查 `ticket = this.getTicketForRun(sessionId, runId)`；
  - 校验 `ticket !== undefined`、`this.isExecutionCurrent(sessionId, ticket.goalId, ticket.executionEpoch)`、`snapshot = this.peekSnapshot(sessionId)` 满足 `snapshot?.status === "active" && snapshot.goalId === ticket.goalId`；
  - 满足则返回 `snapshot`，否则返回 `undefined`。
- **硬约束**：严禁调用异步 `getSnapshot` / `storeFor`，防止在上下文准备热路径触发懒重建与 `active → paused` 归一化（注：`isExecutionCurrent` 含同步 SQLite owner 查询，由 provider 先查 `compactionId` 短路保护）。

### 2.3 `packages/ohbaby-agent/src/services/reminder/goal.ts` & `index.ts`
- `REMINDER_ORDER` 中在 `"mcp-catalog"` 之后、`"todo"` 之前插入 `"goal"`（压缩后先给目标，再给未完成 Todo）。
- `createGoalReminderProvider` 配置：`type: "goal"`, `kind: "snapshot"`, `audience: "primary"`。
- `collect(context)` 按短路顺序执行：
  1. 无 `context.runId` → 返回 `undefined`；
  2. 从 `context.history` 取最新 active `context-summary` 的 `compactionId`（参照 `skill-usage.ts:34-51`）；不存在 → 返回 `undefined`（未压缩步骤直接短路，不查 SQLite owner）；
  3. `snapshot = getActiveGoalForRun(context.sessionId, context.runId)` 为空 → 返回 `undefined`；
  4. 扫描 `[...context.history, ...context.protectedInputs]` 中 `role === "user"`、非摘要（`!isSummaryMessage`）、`isActivePart`、`type === "text"` 且 `!part.ignored` 的 part；**若 `message.info.runtimeInput !== undefined`，仅认可 `sourceId?.startsWith("goal-reminder:")`**（排除 `subagent-result`、普通 `background-task-result`、`subagent-status` 等交付正文）；若任一包含 `renderGoalUntrustedDataTags(snapshot)` → 返回 `undefined`；
  5. 返回 `{ key: JSON.stringify(["goal:v1", snapshot.goalId, compactionId]), text: renderGoalCompactionReminder(snapshot) }`。

### 2.4 `packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts`
- 向 `createReminderCollector` 注册 `createGoalReminderProvider((sessionId, runId) => goalService.activeGoalForRun(sessionId, runId))`；
- 将同文件中 3 处重复的活跃 Goal Run 判定（`L644-655`、`L776-803`、`L1309-1324`）统一收口调用 `goalService.activeGoalForRun`，**严格保留各自原有返回契约**（`undefined` / `null` + 子代理 execution 归属覆盖 / `{}` 提前返回与 `{ deliveryGoalId: snapshot?.goalId ?? null, includeLost: false }`）。

### 2.5 `packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-wakeup.ts`
- 将 `goalTicket?.modelText` 改经 `runtime-opening` 既有的独立 `goalReminder` 字段传入（写入 `goal-reminder:<runId>`），不再拼进会被 `dismissObservations` 关闭的 `subagent-status.body`；不新增 runtime-input kind。

### 2.6 `packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md`
- L80 末尾补半句说明“并在上下文压缩后若目标不可见时自动补回”，运行 `pnpm --filter ohbaby-agent run prompt:generate` 同步 `prompts/templates.generated.ts`。

---

## 3. 改完后的关键不变量

1. **压缩后结构前缀稳定**：补回 reminder 经现有 `persistReminders` 锚定到当前步 `anchorAssistantId`，后续步由 `arrangeReminderHistory` 钉死原位，不改写旧前缀；且因落盘后的 `goal` reminder 可命中自身，后续步可见性命中不再重复发。
2. **去重与容错自洽**：采用 `kind: "snapshot"` + `compactionId`，同一次压缩至多保留一份有效可见提醒；若前次补发因锚定 assistant 缺失/无投影而被隐藏，允许后续合法重试准备在同一 `compactionId` 下重发到新锚点；二次压缩淘汰旧补回后再次补回（若旧补回仍保留可见则不重复发）。
3. **无串味、无伪冒充、无 `user-trail` 污染**：非 Goal 自身 Run 被 `activeGoalForRun` 拦截（`/goal replace` 等失效后的新收集立即停止补发，不撤回已准备好的请求）；`subagent-result` 等非 `goal-reminder:` 运行时交付正文不冒充权威 Goal；`synthetic: true` 的 reminder 被 `user-trail.ts` 自然跳过。

---

## 4. 实施后需同步的权威设计文档

实施验收通过后，在 [docs/goals/architecture.md](../architecture.md) 顶部导语补充指向 `improve-6/02-change-spec.md` 的索引链接即可（保留原设计历史，与 `improve-2`–`improve-5` 体例一致）。
