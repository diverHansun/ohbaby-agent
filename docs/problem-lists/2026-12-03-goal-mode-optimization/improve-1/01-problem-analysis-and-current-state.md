# 1. 问题基线与当前实施状态（`improve-1`）

> 时间口径：分析基线为 2026-12-07 仓库 `HEAD`（commit `c8dd4db7`）。本文仅诊断现状与根因，目标方案见 [02-optimization-plan-and-change-scope.md](./02-optimization-plan-and-change-scope.md)。

---

## 1.1 问题陈述

1. **单轮续跑中途发生自动压缩后，权威 Goal 原文从有效上下文消失**：
   - 用户语言：一个 Goal 续跑任务如果单轮做了很多步，中途触发了自动压缩，模型接下来的步骤里就看不到完整的原始目标和完成条件了，只能看摘要里转述的那几句，容易跑偏或漏条件。
   - 技术语言：Goal 目标仅在续跑 Run 开始时通过 `renderGoalTurnPrompt` 写入一条持久化 user 消息（`packages/ohbaby-agent/src/goals/injection.ts:57-76`）。当 `runCompactionCore` 将该消息的 part 标记为 `time.compacted` 后，在本次 Run 结束、下一轮续跑准入之前，没有任何机制将权威 `<untrusted_objective>` 与 `<untrusted_completion_criterion>` 补回模型可见历史。（注：手动 `/compact` 在活跃 Run 占槽期间会被 `adapters/ui-inprocess.ts:4842-4864` 直接拒绝，空闲时走 `compactUnlocked` 不进入 `prepareStepUnlocked`。）
2. **用户消息轨迹（`user-trail`）已刻意排除 Goal，空窗明确留给 Goal 模块自管**：
   - `packages/ohbaby-agent/src/core/context/user-trail.ts:37-40` 主动跳过带 `displayText` 且无媒体的 Goal 续跑消息，压缩摘要的 `<earlier_user_messages>` 不会替 Goal 兜底。
3. **子代理唤醒的 Goal 前缀挂在可丢弃消息上，存在首个请求前即丢失的风险**：
   - `adapters/ui-inprocess/subagent-wakeup.ts:228-238` 当前把 Goal 前缀拼进 `subagent-status` 正文；但 `beforeStep` 先 `reconcile`（`run-input-coordinator.ts:28-35`），有待交付子代理结果时 `continuation-coordinator.ts:73-88` 会调用 `dismissObservations` 关闭尚未发送的 `subagent-status`（`current-run-inputs.ts:787-800`），导致 Goal 前缀随之一并被隐藏。
4. **压缩后重收提醒的通道已就绪，但接入存在三类误触发与误匹配陷阱**：
   - `ContextManager.prepareStepUnlocked`（`context-manager.ts:2006-2009, 2040-2047`）每步发送前都会跑 `collectReminders`、压缩后再重跑一次；若不限定“当前 Goal 自己的 Run”，普通用户 Run 会误发 Goal 提醒；
   - 工具输出、摘要正文、assistant 文本、以及**短子代理结果报告**（`agents/subagents/result-artifacts.ts:234-245` → `continuation-coordinator.ts:107-132`，以 `role: "user"` 非摘要 text part 落盘）都可能原样包含 `<untrusted_objective>`，若可见性扫描只判 `role === "user"` 会把子代理报告误当成权威 Goal。

---

## 1.2 已确认的技术分界

本轮严格遵循 [00-discussion.md](./00-discussion.md) 的分界：
- **续跑主通道归属不变**：`GoalService.admitTurnInBoundary` → `renderGoalTurnPrompt` → 持久化 `user` 消息（带 `displayText`）；
- **压缩后目标补回归属**：由 Goal 侧依托既有 `ReminderProvider` 锚定持久化通道补齐，不改 `user-trail`、不另开临时插槽。具体目标设计见 `02`。

---

## 1.3 `goals` 模块现状

### 1.3.1 goals-duty

- 权威模块职责定义见 [docs/goals/goals-duty.md](../../../goals/goals-duty.md) 与 [docs/goals/improve-5/architecture.md](../../../goals/improve-5/architecture.md)。
- 现状职责：`goals` 拥有 Goal 状态机（`GoalStore`）、续跑编排（`driveGoal` / `GoalService`）、纯函数文本渲染（`injection.ts`）与 4 个内置工具（`CreateGoal` / `UpdateGoal` / `GetGoal` / `SetGoalBudget`）。
- 缺口：模块文档 `architecture.md` §四.1 假设“旧提醒被压缩掉没关系，下一轮续跑会重新生成”，没有覆盖**同一轮 Run 内部发生压缩后剩余步骤**的目标可见性。

### 1.3.2 architecture

- 核心状态出带持久化：`GoalStore`（`packages/ohbaby-agent/src/goals/store.ts:46-505`）基于 `goal_record` 表事件回放，`GoalService`（`packages/ohbaby-agent/src/goals/service.ts:55-920`）按 `sessionId` 维护 `initializedStores`、`epochs`、`tickets` 和唯一 `driving` 协程。
- Goal 进入上下文的三条现有入口：
  1. **普通续跑 Run**：`GoalService.admitTurnInBoundary`（`service.ts:194-250`，ticket 构造在 `L231-245`）生成 `GoalTurnTicket.modelText`，由 `adapters/ui-inprocess.ts:2051-2064` 作为持久化 `user` 消息写入；
  2. **子代理结果唤醒**：`adapters/ui-inprocess/subagent-wakeup.ts:206-239` 准入后将 `goalTicket.modelText` 拼在 `runtimeInput.body` 头部；
  3. **后台任务结果唤醒**：`adapters/ui-inprocess/background-task-wakeup.ts:206-279` 与 `adapters/ui-runtime/runtime-opening.ts:41-53` 写入一条 `sourceId = goal-reminder:${runId}` 的 `protectedInputs` 消息。
- 关键耦合现状：判断“某 `(sessionId, runId)` 是否属于当前活跃 Goal 的合法执行”的 3 行逻辑（`getTicketForRun` + `isExecutionCurrent` + `peekSnapshot()?.status === "active"`）目前在 `packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts` 里重复出现了三次（`L644-655`、`L776-788`、`L1309-1324`），尚未收口到 `GoalService` 方法。

### 1.3.3 data-model

- `GoalSnapshot`（`packages/ohbaby-agent/src/goals/types.ts:29-42`）包含 `goalId`、`objective`（最大 6000 UTF-16 字符）、可选 `completionCriterion`（最大 6000 UTF-16 字符）、`status`、`turnsUsed`、`wallClockMs`、`budgetLimits`、`budget: GoalBudgetReport`。
- 本轮不涉及任何数据结构变更或数据库 schema 迁移。

### 1.3.4 dfd-interface

- `injection.ts:40-54` 的 `untrustedBlock(snapshot)` 目前是模块私有函数，同时输出“不可信数据说明 + `<untrusted_objective>` + 可选 `<untrusted_completion_criterion>`”；`budgetLines(report)`（`injection.ts:18-38`）同样为私有函数，暂无单独面向压缩恢复的渲染与块匹配导出。
- `GoalService` 已有同步只读的 `peekSnapshot(sessionId)`（`service.ts:102-104`）和异步的 `getSnapshot(sessionId)`（`service.ts:530-533`）。注意 `getSnapshot` 内部调用 `storeFor(sessionId)`，若未初始化会触发懒重建并自带 `active → paused` 归一化（`service.ts:106-131`），不可在上下文准备热路径中随意调用。

### 1.3.5 use-case

- 长周期 Goal 单轮执行大量工具调用，触达 `COMPRESSION_THRESHOLD = 0.9`（`core/context/constants.ts:1`）触发自动压缩；`findCutPoint`（`core/context/compaction-policy.ts:142-203`）仅保留尾部约 `KEEP_RECENT_TOKENS = 20_000` tokens 的消息组，早期的 Goal 起始 user 消息大概率落入被压缩区间。压缩后，同 Run 后续步骤继续推进任务甚至调用 `UpdateGoal(complete)`，此时模型上下文里只剩摘要对目标的转述。
- 手动 `/compact` 在活跃 Run 占槽期间会被 `adapters/ui-inprocess.ts:4842-4864` 与 `adapters/ui-runtime/composition.ts:1832-1848` 拒绝；空闲时手动 `/compact` 走 `context-manager.ts:1824-1867` 的 `compactUnlocked`（不进 `prepareStepUnlocked`），随后用户 `/goal resume` 会开启新 Run 并自带开场 Goal 消息。

### 1.3.6 non-functional

- **Prompt Cache 结构前提**：`ohbaby-agent` 通过不可变前缀 + 锚定持久化 reminder 保持压缩后的稳定结构前缀；任何在旧消息中间插入/删除临时消息的方案都会击穿前缀。
- **小窗口安全边界**：`objective` 与 `completionCriterion` 合计 UTF-16 长度上限为 12,000（按语种不同对应不同 token 数，并非固定值）。由于自动压缩按不含新补回 reminder 的请求尾部做测量（`context-manager.ts:1609-1708, 2011-2038`，且余量还可能被可选 `userTrail` 占用），压缩后重收补回的 reminder 若使最终请求超预算，lifecycle 预检会直接返回 `context_overflow`，不发送超限请求、也不会进入供应商报 overflow 后的强制压缩重试（`core/lifecycle/lifecycle.ts:184-226, 762-790, 835-885`）。
- **同步只读但含 SQLite owner 查询**：`GoalService.isExecutionCurrent` 内部会调用 `persistence.activeOwner` 做同步 SQLite 查询（`goals/persistence.ts:49-64`），在未压缩步骤若先检查 `compactionId` 可直接短路跳过该查询。
- **静默失败风险**：`createReminderCollector` 会 `catch` 并忽略单个 provider 的异常（`services/reminder/index.ts:122-126`），若接线或闭包存在运行时错误，不会抛出崩溃，而是静默失效。

### 1.3.7 test

- 现有相关测试：
  - `packages/ohbaby-agent/src/goals/injection.unit.test.ts` & `injection.contract.test.ts`：覆盖 `renderGoalTurnPrompt` 与转义契约；
  - `packages/ohbaby-agent/src/adapters/goal-context.integration.test.ts`（`I16/U2/U13` L46）：手动部分在 `blocked` 后压缩再 `/goal resume`（属于下一次新 Run）；自动部分先灌旧历史再启动 Goal，且 fixture 普通 step 返回 `stop`，**无法证明同一 Goal Run 开场被压掉后的后续步立刻补回**；同时其辅助函数 `latestUserText` 跳过 system-reminder，落盘统计则把所有含目标标签消息都算作开场，直接复写需拆分统计口径；
  - `packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-wakeup.integration.test.ts:395-414`：验证了子代理结果抵达模型和状态消息落盘，但未验证 `subagent-status` 被关闭后 Goal 原文是否抵达首条模型请求；
  - `packages/ohbaby-agent/src/services/reminder/reminder.unit.test.ts`、`todo.unit.test.ts`、`skill-usage.unit.test.ts`：覆盖 reminder collector 去重、排序与压缩后补发。
- 风险缺口：缺少针对“同 Run 自动压缩补回”、“子代理唤醒 `goal-reminder` 独立交付”、“子代理结果正文不冒充权威 Goal”、“普通用户 Run 不误发”、“失败锚点重发与二次压缩”、“真实装配入口防静默吞错”以及“小窗口补回两类结果”的测试。

---

## 1.4 `services/reminder` 与 `core/context` 现状

- **`services/reminder/index.ts`**：
  - `REMINDER_ORDER`（L8-16）：`instructions` → `environment` → `mode` → `mcp-catalog` → `todo` → `skill-usage` → `repeat-tool`（共 7 类）。
  - 两种去重模式（L140-146）：
    - `kind: "snapshot"`：比对当前**有效** `context.history` 中同类型最后一条 reminder 的 `key`（`latest.get(type) === body.key`）。历史被压缩淘汰后 `latest` 自然清空；
    - `kind: "event"`：将 `fullHistory` 去掉 `compacted` 标记后回放构建 `events` 集合（L96-114），已退场的旧事件 key 仍被记住。
- **`services/reminder/todo.ts`（现成压缩恢复模板）**：
  - `kind: "snapshot"`，通过 `latestCompactionId`（L50-65）与有效历史可见性扫描（L98-133）计算 `missingAfterCompaction`（L144-145），并将 `compactionId` 编入 `key`（L150-157）。
- **`core/context/context-manager.ts`**：
  - `prepareStepUnlocked`（L1965-2111）在每一步先跑 `collectReminders(input, assembled, date)`（L2006-2009）；若 `runCompaction` 产出新投影（`finalContext !== assembled`），立刻以 `finalContext` 重跑 `collectReminders`（L2040-2047），最后由 `persistReminders`（L2088-2092）将选中的 reminder 锚定到本步 `anchorAssistantId` 持久化。
- **`core/context/reminder-history.ts`**：
  - `arrangeReminderHistory`（L12-46）在后续每步把已持久化的 reminder 固定放在其 `anchorAssistantId` 对应的 assistant 消息之前，位置不可变，保证前缀稳定。
- **`core/context/user-trail.ts`**：
  - L39-40 排除带 `displayText` 且无媒体的 Goal 续跑消息；L57 仅收 `origin === "user"` 或 `subagent-message`；L60 跳过 `part.synthetic`。因此 `system-reminder`（`synthetic: true`、origin 非 user）天然不会进入 `<earlier_user_messages>`。

---

## 1.5 跨模块一致性与既有文档对照

| 既有文档 / 决议 | 文档说的 | 当前代码做的 | 现状 Gap |
|---|---|---|---|
| [docs/goals/architecture.md](../../../goals/architecture.md) §四.1 | 旧提醒被压缩没关系，下一轮续跑重生成 | 确实只在下一轮续跑重新生成 | 遗漏同轮压缩后的剩余步骤 |
| [2026-10-18-system-reminder](../../2026-10-18-system-reminder/00-discussion.md) | Goal 续跑不做成 reminder provider | Goal 续跑走持久化 user 消息 | 尚未为“压缩后补回”划清与续跑通道的边界 |
| [2026-12-01-agent-loop-hardening/improve-3](../../2026-12-01-agent-loop-hardening/improve-3/00-discussion.md) D2 | Goal 不进入用户消息轨迹，压缩后由 Goal 自己放回 | `user-trail.ts` 已排除 Goal，但 Goal 侧未实现补回 | 压缩后存在目标原文空窗 |
| `primary/base.md:80` | `every continuation turn begins with a goal reminder` | 仅续跑开头有，压缩后无 | 静态说明尚未覆盖压缩后补回场景 |

---

## 1.6 改动影响面（现状视角）

从当前模块职责看，本议题将触及以下四个位置，不涉及持久化 schema、SDK 契约与 CLI/Web 界面：

- **`packages/ohbaby-agent/src/goals/`**：现有 `injection.ts` 的 `untrustedBlock`/`budgetLines` 均为私有函数，且 `service.ts` 尚未收口 `composition.ts` 重复三次的活跃 Goal Run 判定；
- **`packages/ohbaby-agent/src/services/reminder/`**：现有 7 类 `REMINDER_ORDER` 与 provider 集合中不含 Goal 恢复；
- **`packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-wakeup.ts`**：当前把 Goal 文本拼在 `subagent-status` 正文内，而未复用 `adapters/ui-runtime/runtime-opening.ts:41-47` 已有的独立 `goalReminder` 字段；
- **`packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts`**：`contextManager`（L1142）与 `goalService`（L1616）在此装配，是唯一连接两者的装配根；
- **`packages/ohbaby-agent/src/core/system-prompt/`**：`prompts/primary/base.md:80` 及其生成产物 `prompts/templates.generated.ts`、`__tests__/prompt-assets.unit.test.ts` 与 `adapters/goal-context.integration.test.ts` 存在配套文档与测试关联。

---

## 1.7 SWE 原则审视摘要

对照 `learn-swe-before-after-implement` 核心透镜审视当前基线：
- **消灭偶然复杂度（00 哲学 / KISS）**：`ContextManager` 与 `ReminderProvider` 已经提供了“压缩后重收 + 锚定持久化 + 前缀保缓存”的完整骨架；复用该骨架比在 `ContextManager` / `serializer` 另开临时插槽或改造 `compaction-policy` 活动部件少得多。
- **依赖方向与信息隐藏（02 基础受力）**：当前 `goals` 与 `services/reminder` 彼此解耦，由装配根 `composition.ts` 组合；后续扩展须保持该依赖方向，不让 `goals` 反向依赖 `core/context` 或 `services/reminder`。
- **防静默失败与可验证性（07 工程实践）**：当前 `createReminderCollector` 吞异常（`services/reminder/index.ts:122-126`），纯单测无法覆盖装配根接线风险，必须依赖真实装配入口的集成测试兜底。
- **克制范围（YAGNI）**：当前 `replaceGoal` 等状态迁移已经由 `executionEpoch` 拦截旧 Run，不存在同 Run 内目标文本变更问题；提示词三处重复文案属于存量技术债，不应与本轮捆绑。
