# 2. 优化方案与改动面（`improve-1`）

> 本文件是交给**后续开发会话或开发者**的执行契约。规划会话不直接改代码；开发完成后另起验收会话对照本文与 [04-test-and-acceptance.md](./04-test-and-acceptance.md) 产出 `05-implementation-acceptance.md`。
>
> 模块级精简规格投影见 [docs/goals/improve-6/02-change-spec.md](../../../goals/improve-6/02-change-spec.md)。

---

## 2.1 方案总览

在保持现有 Goal 续跑通道（每轮开头写入持久化 user 消息）和 `ContextManager` 上下文组装结构完全不变的前提下，完成两件相互咬合的小改动：
1. 新增一个面向主代理的只读恢复型 `ReminderProvider`（`type: "goal"`, `kind: "snapshot"`, `audience: "primary"`）：当且仅当 **会话有效历史中存在最新 active `compactionId`**、**当前步属于正在活跃执行的 Goal 自身 Run**、且 **当前有效历史与 `protectedInputs` 的可信 `user` 文本（不含摘要、不含 `subagent-result` / 普通后台结果等交付正文）中不再可见当前 Goal 的标签块** 时，补发一次精简版 Goal 提醒，由现有 `persistReminders` 锚定到本步 `anchorAssistantId` 持久化；后续步骤由 `arrangeReminderHistory` 钉在原位不动，保住压缩后的稳定结构前缀；
2. 将 `subagent-wakeup.ts` 改为复用 `runtime-opening.ts` 既有的独立 `goalReminder` 字段（写入 `goal-reminder:<runId>`），不再把 Goal 拼在会被 `dismissObservations` 关闭的 `subagent-status` 正文上，确保子代理唤醒时 Goal 稳定抵达首个请求且与后台任务唤醒走统一来源标识。

```mermaid
flowchart TD
    A["prepareStepUnlocked 开始"] --> B["初收 collectReminders<br/>（无 compactionId 直接短路；若已有旧摘要且目标不可见也可在此补回）"]
    B --> C{"runCompaction 提交且投影变化?"}
    C -->|否| H["沿用初收 tail 计量与条件落盘"]
    C -->|是：finalContext !== assembled| D["以 finalContext 重跑 collectReminders"]
    D --> E["goal provider 闸门（短路优先）"]
    E --> E1{"1. 主代理 & 存在 runId & 存在 latestCompactionId?<br/>2. activeGoalForRun(sessionId, runId) 命中?<br/>3. 可信 user 非摘要文本中找不到 untrusted 标签块?"}
    E1 -->|任一不满足| F["返回 undefined（不发）"]
    E1 -->|全部满足| G["输出精简 Goal 提醒<br/>key = [goal:v1, goalId, compactionId]"]
    G --> I["collector 校验 snapshot latest !== key<br/>最终计量 + 条件 persistReminders 锚定落盘"]
    I --> J["后续 step：arrangeReminderHistory 钉在原锚点<br/>可见性命中 -> 不再重复发 -> 压缩后结构前缀稳定"]
```

---

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|
| 恢复通道 | 复用 `ReminderProvider` 锚定持久化 | 零新基础设施，复用 `context-manager.ts:1989-2092` 收集/压缩后重收/条件落盘与 `arrangeReminderHistory` 锚定逻辑；保住压缩后的结构前缀，`/goal replace` 或 `complete` 不会打穿摘要后整段缓存 | ① `opencode` 式 `index=1` 临时插槽<br>② `codex` 式压缩 Pin 保留 | 需细化 2026-10-18 决议边界：续跑仍走原通道，provider 只做压缩后兜底 |
| 触发闸门与短路顺序 | 先查 `context.runId` 与有效 `latestCompactionId`，再查 `GoalService.activeGoalForRun(sessionId, runId)` | `collectReminders` 每步都跑；先查 `compactionId` 可让未压缩步骤直接短路，跳过 `isExecutionCurrent` 内部的同步 SQLite `activeOwner` 查询；`activeGoalForRun` 拦截普通用户 Run（如 `CreateGoal` 同轮或续跑间隙提问）并收口 `composition.ts` 三处重复逻辑 | 只检查 `peekSnapshot()?.status === "active" && !isSubagent` / 先查 ticket 再查 `compactionId` | 无额外代价；注意 `activeGoalForRun` 接受可选 `runId` 并在缺失时短路，且不改变三处调用方的既有返回契约 |
| 可见性扫描范围与来源隔离 | 仅扫 `[...history, ...protectedInputs]` 中 `role === "user"`、`!isSummaryMessage`、`isActivePart`、`type === "text"`、`!part.ignored` 的 part；**若 `message.info.runtimeInput !== undefined`，仅认可 `sourceId?.startsWith("goal-reminder:")`**，排除 `subagent-result`、普通 `background-task-result`、`subagent-status` 等交付正文；与渲染共用 `renderGoalUntrustedDataTags`（仅转义值、不转义外层标签；`renderReminderText` 不做二次转义，落盘后的 `goal` reminder 可命中自身） | 防止工具输出、摘要正文、assistant 文本以及**短子代理结果报告**（存为 `role: "user"`）冒充宿主权威 Goal；共用函数保证转义一致且支持落盘回读自匹配 | 仅按 `role === "user"` 扫描 / 全量历史文本匹配 | 极低（多 2 行 `runtimeInput` 来源判断） |
| 子代理唤醒 Goal 输入交付 | `subagent-wakeup.ts` 改为传 `goalReminder: goalTicket?.modelText` 给 `runtime-opening.ts`（写入独立的 `goal-reminder:<runId>`），不再拼进 `subagent-status.body` | `beforeStep` 的 `dismissObservations` 会在有待交付子代理结果时关闭未发送的 `subagent-status`，导致挂在其上的 Goal 前缀在首个模型请求前丢失；复用已有 `goalReminder` 不新增 runtime-input kind，且后台结果确认只认 `background-task:` 来源不会误认 | 保留拼在 `subagent-status.body` / 新增专门 runtime-input kind | 改动仅 2 行，且让两类唤醒路径统一 |
| Provider `kind` 与去重 `key` | `kind: "snapshot"`，`key = JSON.stringify(["goal:v1", snapshot.goalId, compactionId])` | `event` 会回放 `fullHistory` 导致二次压缩后永不再补；`snapshot` + `compactionId` 保证**同一次压缩至多保留一份有效可见提醒**，且当某次落盘因锚定 assistant 缺失/无投影而被 `arrangeReminderHistory` 隐藏时，允许后续合法准备（如流重试）在同一 `compactionId` 下按需重发到新锚点；二次压缩淘汰旧提醒后再次补发（若旧提醒仍保留可见则不重复发） | `kind: "event"` / key 混入 `turnsUsed`、`wallClockMs` / 用 `fullHistory` 堵死重发 | 规格须明确表述为“同一次压缩至多一份有效可见提醒”，而非绝对单次 |
| 放回正文内容 | 简短恢复说明 + 共用 `untrustedBlock`（不可信数据声明 + `<untrusted_objective>` + 可选 `<untrusted_completion_criterion>`）+ `budgetLines(snapshot.budget)` | 去掉压缩瞬间即过时的 `Progress … elapsed` 计时行；不重复 `GOAL_CONTINUATION_CORE`；没设预算时 `budgetLines` 为空，75% 自动带收敛提示 | 全量重发 `renderGoalTurnPrompt` | 极端长目标（UTF-16 上限 12,000）补回后可能超出小窗口剩余空间，由 lifecycle 预检直接返回 `context_overflow` 防发超限请求 |
| `REMINDER_ORDER` 位置 | 置于 `mcp-catalog` 之后、`todo` 之前 | 压缩后 `todo` 也会补发，先给目标再给未完成 Todo 语义更顺；`repeat-tool` 保持末尾 | 放在 `repeat-tool` 之后 | 非 Goal 硬编码顺序测试（如 `composition.unit.test.ts:2411`）不触发 `goal` 故不受影响 |
| 状态读取方式 | 同步只读 `GoalService.activeGoalForRun`（基于 `getTicketForRun` + `isExecutionCurrent` + `peekSnapshot`） | 严禁调用异步 `getSnapshot` / `storeFor`，防止在上下文准备路径触发懒重建与 `active → paused` 归一化 | `await goalService.getSnapshot(sessionId)` | 注意 `isExecutionCurrent` 含同步 SQLite owner 查询，已靠先查 `compactionId` 短路保护 |
| 并发与失效语义 | `/goal replace` / `pause` / `cancel` / `complete` 走 `invalidate` 递增 epoch 后，**新收集不再产生提醒** | 与现有 `G26/G27` 语义一致，不承诺撤回已经准备好的 in-flight 请求，不引入跨模块锁 | 给 Goal 与 ContextManager 新增跨模块锁 | 与现有架构完全一致，零新增锁复杂度 |

---

## 2.3 分阶段实施

> 全部 Stage 均属于 `improve-1` 同一轮；不因分阶段另开 `improve-2`。

### Stage 1：Goal 渲染块提取、活跃 Run 判定收口与 `goal` ReminderProvider 实现

- **目标**：完成核心纯函数、`GoalService.activeGoalForRun` 与 `services/reminder/goal.ts` 的实现及单元测试，尚不改动装配根、唤醒适配器与提示词文案。
- **改动文件清单**：
  - `packages/ohbaby-agent/src/goals/injection.ts`：
    - 拆出并导出 `renderGoalUntrustedDataTags(snapshot)`（仅对值做 `escapeUntrustedText`，产出 `<untrusted_objective>...</untrusted_objective>` 及可选 `<untrusted_completion_criterion>...</untrusted_completion_criterion>`，供渲染与可见性扫描共用）；
    - `untrustedBlock(snapshot)` 内部复用前者；
    - 新增并导出 `renderGoalCompactionReminder(snapshot)`：产出精简恢复正文（简短说明 + `untrustedBlock(snapshot)` + `budgetLines(snapshot.budget)`，不含 `Progress` 行与 `GOAL_CONTINUATION_CORE`）。
  - `packages/ohbaby-agent/src/goals/service.ts`：
    - 新增同步只读方法 `activeGoalForRun(sessionId: string, runId?: string): GoalSnapshot | undefined`：若 `!runId` 直接返回 `undefined`；查 `ticket = this.getTicketForRun(sessionId, runId)`，校验 `ticket !== undefined`、`this.isExecutionCurrent(sessionId, ticket.goalId, ticket.executionEpoch)` 及 `snapshot = this.peekSnapshot(sessionId)` 满足 `snapshot?.status === "active" && snapshot.goalId === ticket.goalId`，命中返回 `snapshot`，否则 `undefined`。
  - `packages/ohbaby-agent/src/goals/index.ts`：导出 `renderGoalUntrustedDataTags`、`renderGoalCompactionReminder`。
  - `packages/ohbaby-agent/src/services/reminder/index.ts`：在 `REMINDER_ORDER` 中将 `"goal"` 插入 `"mcp-catalog"` 之后、`"todo"` 之前。
  - `packages/ohbaby-agent/src/services/reminder/goal.ts`（新增）：
    - 实现 `createGoalReminderProvider(getActiveGoalForRun: (sessionId: string, runId: string) => GoalSnapshot | undefined): ReminderProvider`；
    - `type: "goal"`、`kind: "snapshot"`、`audience: "primary"`；
    - `collect(context)` 严格按短路顺序执行：
      1. `!context.runId` → `undefined`；
      2. 从 `context.history` 查找最新 active `context-summary` 的 `compactionId`（参照 `skill-usage.ts:34-51`）；缺失 → `undefined`；
      3. `snapshot = getActiveGoalForRun(context.sessionId, context.runId)`；为空 → `undefined`；
      4. 扫描 `[...context.history, ...context.protectedInputs]`：仅看 `info.role === "user"`、`!isSummaryMessage(message)`，且若 `info.runtimeInput !== undefined` 仅允许 `info.runtimeInput.sourceId?.startsWith("goal-reminder:")`（拒绝 `subagent-result`、普通 `background-task-result`、`subagent-status`）；遍历 `isActivePart(part) && part.type === "text" && !part.ignored`，若任一 `part.text.includes(renderGoalUntrustedDataTags(snapshot))` → `undefined`；
      5. 返回 `{ key: JSON.stringify(["goal:v1", snapshot.goalId, compactionId]), text: renderGoalCompactionReminder(snapshot) }`。
  - 新增 `packages/ohbaby-agent/src/services/reminder/goal.unit.test.ts`，更新 `packages/ohbaby-agent/src/goals/injection.unit.test.ts`、`packages/ohbaby-agent/src/goals/service.unit.test.ts`（覆盖 `activeGoalForRun` 各分支）与 `packages/ohbaby-agent/src/services/reminder/reminder.unit.test.ts`。
- **完成定义（DoD）**：
  - `goal.unit.test.ts`、`injection.unit.test.ts`、`service.unit.test.ts`、`reminder.unit.test.ts` 全绿；
  - 覆盖全部闸门反例（无 `runId`、未压缩先短路、非当前 Goal Run、工具输出/摘要/assistant/真实 `subagent-result` 伪命中、真实 `renderReminderText` 包装及 `& < >` 自命中、失败锚点重发、二次压缩、子代理隔离）。

### Stage 2：装配接线、子代理唤醒 Goal 输入统一、静态提示词同步与真实入口集成验证

- **目标**：把 `goal` provider 接入 `composition.ts`，收口三处 Goal Run 判定，修复子代理唤醒 Goal 输入交付，同步 `primary/base.md` 半句说明，并用真实入口集成测试锁死自动/手动压缩、唤醒交付与小窗口边界。
- **改动文件清单**：
  - `packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts`：
    - 在 `createReminderCollector([...])` 中注册 `createGoalReminderProvider((sessionId, runId) => goalService.activeGoalForRun(sessionId, runId))`；
    - 收口三处既有重复判定（`L644-655`、`L776-803`、`L1309-1324`）调用 `goalService.activeGoalForRun`，**严格保留各自原有返回契约**（`undefined` / `null` + 子代理 execution 归属覆盖 / `{}` 提前返回与 `{ deliveryGoalId: snapshot?.goalId ?? null, includeLost: false }`）。
  - `packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-wakeup.ts`（L228-239）：
    - 将 `goalTicket?.modelText` 经 `runtime-opening` 现有的独立 `goalReminder` 字段传入（由 `acceptRuntimeOpening` 写入 `goal-reminder:<runId>`），`subagent-status.body` 仅保留纯观察文案，不再拼接 Goal 前缀。
  - `packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md`（L80）：在 `While a goal is active, every continuation turn begins with a goal reminder.` 后补半句说明“并在上下文压缩后若目标不可见时自动补回”；
  - 运行 `pnpm --filter ohbaby-agent run prompt:generate` 同步 `packages/ohbaby-agent/src/core/system-prompt/prompts/templates.generated.ts`，按需更新 `packages/ohbaby-agent/src/core/system-prompt/__tests__/prompt-assets.unit.test.ts`。
  - `packages/ohbaby-agent/src/adapters/goal-context.integration.test.ts` & `packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-wakeup.integration.test.ts`：
    - 拆分并补齐自动压缩同 Run 补回测试（T8a）与手动 `/compact` 并发拒绝/空闲恢复测试（T8b），拆分 `I16` 既有统计口径避免 `latestUserText` 漏检 reminder 或落盘计数误判；
    - 新增子代理唤醒真实交付测试（即使 `subagent-status` 被关闭，首条模型请求仍看到完整 Goal 且无重复压缩补发）；
    - 新增小窗口 + 长目标两类结果边界测试（T9）。
  - 实施验收通过后，在 `docs/goals/architecture.md` 顶部导语补充指向 `improve-6/02-change-spec.md` 的索引链接。
- **完成定义（DoD）**：
  - `pnpm --filter ohbaby-agent run prompt:check`、`pnpm --filter ohbaby-agent run typecheck` 与全部目标测试全绿；
  - 真实装配入口验证自动压缩同 Run 补回与子代理唤醒独立 Goal 交付，彻底排除 collector 静默吞异常风险。

---

## 2.4 按包 / 目录的改动面

| 包 / 目录 | 新增 | 修改 | 删除 | 说明 |
|---|---|---|---|---|
| `packages/ohbaby-agent/src/goals/` | — | `injection.ts`, `service.ts`, `index.ts`, `injection.unit.test.ts`, `service.unit.test.ts` | — | 拆出共用标签块渲染与压缩补回函数；收口 `activeGoalForRun` 及单测 |
| `packages/ohbaby-agent/src/services/reminder/` | `goal.ts`, `goal.unit.test.ts` | `index.ts`, `reminder.unit.test.ts` | — | 新增 `goal` provider 并注册进 `REMINDER_ORDER` |
| `packages/ohbaby-agent/src/adapters/ui-runtime/` | — | `composition.ts` | — | 接入 `goal` provider，保契约收口 3 处重复判定 |
| `packages/ohbaby-agent/src/adapters/ui-inprocess/` | — | `subagent-wakeup.ts`, `subagent-wakeup.integration.test.ts` | — | 子代理唤醒改走 `runtime-opening` 独立 `goalReminder` 并补真实交付测试 |
| `packages/ohbaby-agent/src/core/system-prompt/` | — | `prompts/primary/base.md`, `prompts/templates.generated.ts`, `__tests__/prompt-assets.unit.test.ts` | — | 补半句压缩补回说明并重生成资产 |
| `packages/ohbaby-agent/src/adapters/` | — | `goal-context.integration.test.ts` | — | 拆分自动/手动压缩真实入口集成测试 + 小窗口两类结果测试 |
| `docs/goals/` | `improve-6/01-current-state.md`, `02-change-spec.md`, `03-test-criteria.md` | `architecture.md`（验收后补索引导语） | — | 模块级精简改进文档（双向链接） |

---

## 2.5 API / 协议 / 迁移与兼容

- **公开 SDK / RPC / CLI / Web 协议**：零变更。
- **数据库 Schema 与持久化记录**：零变更。`core/message/origin.ts:98-107` 仅校验 `reminderType` 为字符串，SQLite 按 JSON 存取（`core/message/database-store.ts:77-91`），旧记录与新 `reminderType: "goal"` 完全兼容。
- **内部接口兼容**：全仓无对 `ReminderType` 的穷举切换或数据库约束；非 Goal 用例不触发 `goal` provider，不影响既有顺序断言（如 `tests/unit/adapters/ui-runtime/composition.unit.test.ts:2411`）。

---

## 2.6 风险与回滚

| 风险 | 表现与影响 | 缓解措施 |
|---|---|---|
| `createReminderCollector` 吞异常导致静默失效 | 若 `composition.ts` 闭包接线出错或 `goal.ts` 抛异常，压缩后不会补回目标且无报错 | 强制走真实 `composition.ts` 的自动压缩集成测试（T8a）断言请求体中存在补回块 |
| 小窗口模型补回长目标触发预检超限 | 压缩基于旧 tail 测量（余量可能被 `userTrail` 用掉）；重收补回长目标后最终请求可能越线，lifecycle 预检直接返回 `context_overflow` 而非供应商溢出重试 | T9 显式覆盖两类结果（放得下时成功且只补一份；超限时明确失败、不发送超限请求、不打转）；若未来产品要求“必须挤出空间保成功”，届时再在压缩候选计量中预留实际渲染的 Goal 体积 |
| 子代理唤醒 `subagent-status` 被关闭导致目标丢失 | 原实现把 Goal 拼在 `subagent-status.body`，待交付结果会触发 `dismissObservations` 隐藏它 | 本轮已将子代理唤醒统一改为走 `runtime-opening` 独立的 `goalReminder`（`goal-reminder:<runId>`）并用真实测试锁死 |
| 短子代理结果冒充权威 Goal | 短报告以 `role: "user"` 存盘，若引用目标标签块会骗过宽松扫描 | 可见性扫描对 `runtimeInput` 仅认 `goal-reminder:` 前缀，排除 `subagent-result` 等交付正文 |
| `base.md` 修改忘跑生成脚本 | 触发 CI `prompt:check` 失败 | Stage 2 DoD 与 `04` 发布门强制包含 `pnpm --filter ohbaby-agent run prompt:check` 与 `typecheck` |

- **回滚方式**：纯代码级可逆改动，无数据迁移。回滚时从 `composition.ts` 移除 `createGoalReminderProvider` 注册即可停止**新生成**；历史已落盘的 `reminderType: "goal"` 仍可能在模型侧按 anchor 重放，但不会显示在用户 transcript，不需要清理迁移。

---

## 2.7 与 `00` 边界对齐检查

- 复用了现有 `ReminderProvider` 锚定持久化，未动 `ContextManager` / `serializer` 组装结构，保住压缩后的稳定结构前缀（对齐 `00` §2）。
- Claude Opus 5.5 的 6 条硬伤修正与 Codex GPT-6.2 Sol（high）的 4 条后端阻塞修正（子代理唤醒走独立 `goalReminder`、`runtimeInput` 来源隔离、拆自动/手动验收、明确失败锚点重发与小窗口两类结果 + `compactionId` 先行短路）全部落地到 Stage 1 / Stage 2（对齐 `00` §2）。
- 未触碰 `user-trail.ts`，未增加 `replace` 补发条件，未修改手动 `/compact` 并发规则，未把 `improve-2` 混入本轮（对齐 `00` §3）。

---

## 2.8 不在本轮（下一轮候选与延后债）

1. **`improve-2`（下一轮候选，满足分轮判据，待 `improve-1` `05` 闭环后正式开轮）**：
   - Goal 完成前的软性验收规则（`base.md` 净增 ≤ 250 tokens：默认未证明、绿灯需覆盖改动、独立子代理审查契约）；
   - 复用现有 `generic` 子代理，派发措辞禁用 `"read-only"` 改为「仅做验证、不改项目文件、只报告不修复、构建/测试生成物不得静默改动被审工作区（能定向则走指定 scratch 前缀并返回前清理，不能隔离报 `PARTIAL`）」，目标与完成标准原文照抄、信息隔离不传自测结论、`PARTIAL` 不等同于 `PASS`、加 turn 预算软提示（仅另起唤醒 Run 多消耗 1 turn）与审查期不改被审文件提醒；
   - `UpdateGoal(complete)` 工具返回 `note` 保留 `"Goal completed."` 开头并补一句轻量 Grounding 收尾提示（不动 UI notice，保持 `cleared` 元数据不变，不写“不再调用工具”，不加其他硬性要求）。
   - 完整蓝图已登记于根 [README.md](../README.md#下一轮候选improve-2完成前验收与独立子代理审查)。
2. **提示词三处重复文案清理（独立技术债）**：`GOAL_CONTINUATION_CORE`、`primary/base.md` 与 `UpdateGoal` 工具描述存在大量逐字重复，本轮与 `improve-2` 均不捆绑清理。

---

## 2.9 关键改动清单

> 行号为规划基线快照（commit `c8dd4db7`），定位以符号为准。本表不是进度表；实施中不勾选、不回写。

| ID | 类型 | 路径 | 符号 / 小节 | 行号快照 | 要改什么 | 为何承重 |
|---|---|---|---|---|---|---|
| C1 | 代码 | `packages/ohbaby-agent/src/goals/injection.ts` | `untrustedBlock` / `budgetLines` | L18–54 | 拆出共用标签块渲染 `renderGoalUntrustedDataTags`（仅转义值），新增精简压缩补回渲染 `renderGoalCompactionReminder` | 保证渲染、落盘回读自匹配与可见性检测转义完全一致，去掉过时 `Progress` 行 |
| C2 | 代码 | `packages/ohbaby-agent/src/goals/service.ts` | `GoalService` | L137–164 | 新增同步只读方法 `activeGoalForRun(sessionId, runId?)`（基于 `getTicketForRun` + `isExecutionCurrent` + `peekSnapshot`） | 防止非 Goal 普通用户 Run 误触发，禁止在 context 热路径触发异步重建 |
| C3 | 代码 | `packages/ohbaby-agent/src/services/reminder/goal.ts` | `createGoalReminderProvider` | 新增 | 实现 `type: "goal"`, `kind: "snapshot"`, `audience: "primary"` 的压缩后补回 provider（先查 `compactionId` 短路，按 `runtimeInput` 来源排除子代理结果正文） | 本轮核心承重逻辑（闸门、来源隔离、去重 key） |
| C4 | 代码 | `packages/ohbaby-agent/src/services/reminder/index.ts` | `REMINDER_ORDER` | L8–16 | 在 `"mcp-catalog"` 与 `"todo"` 之间插入 `"goal"` | 确定组合 reminder 顺序与类型定义 |
| C5 | 代码 | `packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts` | `createReminderCollector` 及 3 处 Goal Run 判定 | L644–655, L776–803, L1153–1173, L1309–1324 | 注册 `goal` provider，并在保持各自返回契约前提下收口 3 处重复判定 | 唯一装配根，决定生产链路是否真正生效 |
| C6 | 代码 | `packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-wakeup.ts` | `wakeOptions.runtimeInput` | L228–239 | 改为通过 `runtime-opening` 独立的 `goalReminder` 字段传递 Goal 文本，不再拼进可丢弃的 `subagent-status.body` | 修复子代理唤醒时 Goal 前缀可能在首个请求前被 `dismissObservations` 丢弃的隐藏缺陷 |
| C7 | 代码 | `packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md` | `## Goal mode` | L80 | 补半句“压缩后也会补回目标”，并运行 `prompt:generate` 同步生成产物 | 保持系统提示词描述与运行时行为一致 |
| D1 | 文档 | `docs/goals/improve-6/02-change-spec.md` | 模块改动规格 | 新增 | 同步记录 `goals` 模块的压缩补回接口与不变量 | 模块级权威演进记录 |

### 连带影响面（不逐行列出）

- `packages/ohbaby-agent/src/goals/index.ts`：补齐纯函数导出；
- `packages/ohbaby-agent/src/core/system-prompt/prompts/templates.generated.ts` 及 `packages/ohbaby-agent/src/core/system-prompt/__tests__/prompt-assets.unit.test.ts`：随 `base.md` 更新自动重生成与对齐测试；
- `packages/ohbaby-agent/src/goals/injection.unit.test.ts`、`packages/ohbaby-agent/src/goals/service.unit.test.ts`、`packages/ohbaby-agent/src/services/reminder/goal.unit.test.ts`、`packages/ohbaby-agent/src/services/reminder/reminder.unit.test.ts`、`packages/ohbaby-agent/src/adapters/goal-context.integration.test.ts`、`packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-wakeup.integration.test.ts`：配套单测与真实入口集成测试。
