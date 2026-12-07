# 4. 测试与验收标准（`improve-1`）

> 本文定义 `improve-1` 的验证策略与发布门，作为开发自测与后续验收模式（`05-implementation-acceptance.md`）的唯一验收契约。
>
> 模块级精简验收投影见 [docs/goals/improve-6/03-test-criteria.md](../../../goals/improve-6/03-test-criteria.md)。

---

## 4.1 测试范围

本轮围绕真实风险分层覆盖，不追求无意义的覆盖率数字：

- **单元测试**：
  - `packages/ohbaby-agent/src/goals/injection.unit.test.ts`：验证 `renderGoalUntrustedDataTags`（仅转义值、不转义外层标签）与 `renderGoalCompactionReminder` 的转义一致性（含 `&` / `<` / `>` 样本）、可选 `completionCriterion`、去掉 `Progress` 计时行、保留 `budgetLines`（含 75% 收敛提醒）。
  - `packages/ohbaby-agent/src/goals/service.unit.test.ts`：验证 `GoalService.activeGoalForRun(sessionId, runId?)` 的全部边界分支（`runId` 为 `undefined`、无 ticket、过期 epoch、非 active 状态、`goalId` 不匹配、未初始化 session）。
  - `packages/ohbaby-agent/src/services/reminder/goal.unit.test.ts`（新增）：验证 `goal` provider 的短路顺序（先 `compactionId` 再 `activeGoalForRun`）、全部闸门条件、按 `runtimeInput` 来源排除子代理结果正文、真实 `renderReminderText` 包装与落盘回读自命中、失败锚点在同 `compactionId` 下重发、二次压缩、子代理隔离与 `protectedInputs` 兼容。
  - `packages/ohbaby-agent/src/services/reminder/reminder.unit.test.ts`：验证 `REMINDER_ORDER` 中 `"goal"` 位于 `"mcp-catalog"` 之后、`"todo"` 之前，且多 reminder 组合输出顺序正确。
- **集成测试（承重防线）**：
  - `packages/ohbaby-agent/src/adapters/goal-context.integration.test.ts`：拆分为 **自动压缩同 Run 补回（T8a）** 与 **手动 `/compact` 并发拒绝/空闲恢复（T8b）**，并拆分 `I16` 既有统计口径（`latestUserText` 跳过 system-reminder，落盘计数区分开场与补回），证明真实 `composition.ts` 装配链路下没有被 collector 静默吞错；新增小窗口 + 长目标两类结果边界用例（T9）。
  - `packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-wakeup.integration.test.ts`：验证真实子代理唤醒在 `subagent-status` 被 `dismissObservations` 关闭时，仍通过独立的 `goal-reminder:<runId>` 把完整 Goal 送到首个模型请求，且不触发重复压缩补发。
- **资产与类型检查**：
  - `pnpm --filter ohbaby-agent run prompt:check`：确保 `primary/base.md` 修改已同步至 `prompts/templates.generated.ts`；
  - `pnpm --filter ohbaby-agent run typecheck`：确保类型与调用契约零回归；
  - 可选补充一条 SQLite 消息表回读测试，验证 `reminderType: "goal"` 经 JSON 存取后原样读回。

---

## 4.2 关键场景与用例

| ID | 场景 | 类型 | 验证点 | 对应 02 Stage |
|---|---|---|---|---|
| T1 | 共用标签块渲染、转义与真实包装自匹配 | 单测（`injection.unit.test.ts` + `goal.unit.test.ts`） | 含 `&` / `<` / `>` 的 `objective` 与可选 `completionCriterion` 经 `renderGoalUntrustedDataTags` 仅转义值、不转义外层标签；补回正文经 `renderReminderText` 包装并模拟落盘回读后，仍可命中自身；不含 `Progress` 行与 `GOAL_CONTINUATION_CORE`，无预算时无预算行，75% 带收敛提示 | Stage 1 |
| T2 | 非当前 Goal Run 闸门拦截 | 单测（`service.unit.test.ts` + `goal.unit.test.ts`） | ① `runId` 缺失；② 普通用户 Run 刚调用 `CreateGoal` 后 goal 已 active；③ 两轮续跑间插入的普通用户提问；④ `executionEpoch` 已因 `replace`/`pause`/`complete` 失效——以上全部返回 `undefined`，新收集绝不误发 | Stage 1 |
| T3 | 未压缩会话先短路跳过 | 单测（`goal.unit.test.ts`） | `context.history` 中无 active `context-summary`（`compactionId === undefined`）时直接短路返回 `undefined`，且**不调用** `getActiveGoalForRun` 回调（省去同步 SQLite owner 查询） | Stage 1 |
| T4 | 可见性扫描防伪命中与来源隔离 | 单测（`goal.unit.test.ts`） | 压缩后，即便 ① tool output、② assistant 文本、③ `context-summary` 摘要正文、④ **经 `buildRuntimeInputMessage` 构造的真实 `subagent-result` / 普通 `background-task-result` / `subagent-status`** 中原样出现当前目标标签块，均不视为权威 Goal，仍判定“不可见”并正确补回 | Stage 1 |
| T5 | 三条权威入口不重复注入 & 真实子代理唤醒交付 | 单测（`goal.unit.test.ts`）+ 集成（`subagent-wakeup.integration.test.ts`） | 目标块出现在 ① 普通续跑 user 消息、② `goal-reminder:<runId>` 独立唤醒输入、③ 已落盘的 `goal` reminder 时均判定可见不重复发；真实子代理唤醒下，即便 `subagent-status` 被 `dismissObservations` 关闭，首条模型请求仍看到完整 Goal 且无额外压缩补发 | Stage 1 + Stage 2 |
| T6 | 同压缩去重、失败锚点重发与二次压缩 | 单测（`goal.unit.test.ts` + `reminder.unit.test.ts`） | ① 第 1 次压缩（`c1`）补发并可见后，同 `c1` 后续步不重发；② 若前次补发因锚定 assistant 缺失/无投影而被 `arrangeReminderHistory` 隐藏，同 `c1` 后续重试准备允许重新补发到新锚点；③ 第 2 次压缩（`c2`）淘汰旧提醒后再次补发（若旧提醒仍保留可见则不重复发） | Stage 1 |
| T7 | 子代理隔离与 `REMINDER_ORDER` 顺序 | 单测（`reminder.unit.test.ts`） | `isSubagent === true` 时永不触发 `goal` provider；主代理压缩后同时触发 `goal` 与 `todo` 时，`goal` 出现在 `todo` 之前、`mcp-catalog` 之后；非 Goal 用例顺序不变 | Stage 1 |
| T8a | 真实装配入口：自动压缩同 Run 补回 | 集成（`goal-context.integration.test.ts`） | 同一已绑定 Goal Run 正常开场，经多步工具结果触发自动压缩（配错误摘要 `wrongSummary`），证明开场 part 已被压掉；紧随压缩的下一个 `agent-step` 中目标块恰好出现 **1 次**且来自 `goal` reminder（不进入 `<earlier_user_messages>`）；稳定工具集合下的再下一步仍可见同一条提醒、无新落盘且压缩后结构前缀保持不变 | Stage 2 |
| T8b | 真实装配入口：手动 `/compact` 并发与恢复 | 集成（`goal-context.integration.test.ts`） | 活跃 Goal Run 占槽期间拒绝手动 `/compact`；空闲（如 `paused`/`blocked`）时手动 `/compact` 正常提交摘要；随后 `/goal resume` 开启新 Run 自带开场 Goal 消息且不触发重复压缩补发 | Stage 2 |
| T9 | 小窗口 + 超长目标两类结果边界 | 集成（`goal-context.integration.test.ts`） | ① 窗口放得下补回后的长目标 → 成功发送且只补一份；② 压缩后因旧 tail 测量未预留补回体积导致最终请求越线 → lifecycle 预检直接返回 `context_overflow`，**不发送超限 agent 请求，不反复压缩打转** | Stage 2 |
| T10 | 提示词资产与类型同步校验 | 脚本 + 单测 | `pnpm --filter ohbaby-agent run prompt:check`、`pnpm --filter ohbaby-agent run typecheck` 与 `__tests__/prompt-assets.unit.test.ts` 全部通过 | Stage 2 |

---

## 4.3 集成边界

- **`goals` ↔ `services/reminder` ↔ `adapters/ui-runtime/composition.ts`**：验证 `composition.ts` 闭包延迟引用 `goalService.activeGoalForRun` 无 TDZ 异常、无异步 `storeFor` 副作用，且 3 处收口后的调用方（`L644-655`、`L776-803`、`L1309-1324`）返回契约与原实现完全等价。
- **`adapters/ui-inprocess/subagent-wakeup.ts` ↔ `adapters/ui-runtime/runtime-opening.ts` ↔ `background-task-inputs.ts`**：验证子代理唤醒改用 `goalReminder` 写入 `goal-reminder:<runId>` 后，不受 `dismissObservations` 影响，且后台结果确认逻辑（只认 `background-task:`）不会误认该消息。
- **`services/reminder` ↔ `core/context/context-manager.ts` ↔ `user-trail.ts`**：验证压缩后重收集、条件落盘、`arrangeReminderHistory` 锚定定位，以及 `synthetic: true` 提醒不进入 `<earlier_user_messages>`。

---

## 4.4 回归清单

本轮实施完成后，必须确认以下既有行为零破坏：

1. 普通非 Goal 会话与子代理会话的上下文组装、reminder 集合与结构前缀完全不变（含 `tests/unit/adapters/ui-runtime/composition.unit.test.ts:2411`）；
2. Goal 正常续跑（未触发压缩时）仍仅在 Run 开头写入一条持久化 user 消息，不额外产生 `goal` reminder，且不触发额外 SQLite owner 查询；
3. 子代理唤醒与后台任务唤醒的 `displayText` 与结果交付逻辑不回归；
4. Goal `replace` / `pause` / `cancel` / `complete` 触发 `invalidate` 后，失效后的新收集不再产生 Goal 提醒，既有 `G26/G27` 并发测试保持通过；
5. 在仓库根目录执行以下发布门命令全部通过：
   - `pnpm exec vitest run packages/ohbaby-agent/src/goals packages/ohbaby-agent/src/services/reminder packages/ohbaby-agent/src/core/context packages/ohbaby-agent/src/adapters/goal-context.integration.test.ts packages/ohbaby-agent/src/adapters/goal-execution.integration.test.ts packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-wakeup.integration.test.ts tests/unit/adapters/ui-runtime/composition.unit.test.ts`
   - `pnpm --filter ohbaby-agent run prompt:check`
   - `pnpm --filter ohbaby-agent run typecheck`

---

## 4.5 验收标准（发布门）

| 项 | 标准 | 如何验证 |
|---|---|---|
| 自动压缩同 Run 补回 | 自动压缩切掉 Goal 开场消息后，同 Run 下一次 `agent-step` 精准补回权威目标块恰好 1 次，不进 `<earlier_user_messages>`，后续步结构前缀稳定且不新落盘 | 运行 `goal-context.integration.test.ts`（T8a） |
| 手动 `/compact` 契约一致 | 运行中拒绝，空闲提交摘要，恢复后新 Run 正常开场且不重复补发 | 运行 `goal-context.integration.test.ts`（T8b） |
| 子代理唤醒稳定交付 | `subagent-status` 被关闭时，首个模型请求仍收到 `goal-reminder:<runId>` 中的完整 Goal，且无重复压缩补发 | 运行 `subagent-wakeup.integration.test.ts`（T5） |
| 零误触发与防伪冒充 | 普通用户 Run、未压缩先短路、失效 epoch、子代理作用域绝不发；工具输出/摘要/assistant/真实 `subagent-result` 不骗过扫描 | 运行 `goal.unit.test.ts` & `service.unit.test.ts`（T2–T4、T7） |
| 去重与小窗口边界 | 失败锚点允许同 `compactionId` 重发、二次压缩可再补；小窗口放得下时成功，超限时明确 `context_overflow` 不发超限请求不打转 | 运行 `goal.unit.test.ts`（T6）与 `goal-context.integration.test.ts`（T9） |
| 资产与类型 | `prompt:check`、`typecheck` 与全部目标测试套件全绿 | 执行 §4.4 全部三条发布门命令 |

---

## 4.6 对抗性审查要点（红队视角）

| 攻击面 | 风险场景 | 防御设计 | 残余风险 |
|---|---|---|---|
| **静默异常吞没** | `createReminderCollector` 捕获并吞掉 provider 异常（`services/reminder/index.ts:122-126`），若 `composition.ts` 闭包或方法名写错，单测全绿但线上静默失效 | T8a 走真实 `composition.ts` 装配断言请求体中存在 `goal` reminder 补回块 | 若未来有人绕过 `composition.ts` 新建 `ContextManager`，需自行决定是否注册 `goal` provider |
| **子代理结果正文冒充权威 Goal** | 短子代理报告存为 `role: "user"` 文本，若引用当前目标标签块会骗过宽松扫描导致漏补 | 扫描对 `runtimeInput` 仅认 `sourceId?.startsWith("goal-reminder:")`，拒绝 `subagent-result` / 普通 `background-task-result` / `subagent-status` | 用户在 Run 中插话（`user-steer`）时，即使原样粘贴目标标签块，也不算宿主已交付目标。如果压缩后只剩这条插话，宿主仍会补回目标。 |
| **子代理唤醒目标随 `subagent-status` 被关闭** | 有待交付子代理结果时，`dismissObservations` 关闭未发送的 `subagent-status`，把拼在其正文里的 Goal 一并丢弃 | 改走 `runtime-opening.ts` 独立的 `goalReminder`（`goal-reminder:<runId>`），并用 T5 真实唤醒测试锁死 | 无残余风险 |
| **非 Goal Run 串味 & 热路径副作用** | 普通用户 Run 误发 Goal 提醒，或热路径误调异步 `getSnapshot` 触发 `active → paused` 归一化 | 先查 `compactionId` 短路，再经 `activeGoalForRun`（仅用同步 `peekSnapshot` + `isExecutionCurrent`）强校验 | `/goal replace` 不撤回已经准备好的 in-flight 请求，仅阻止失效后的新收集（与既有 `G26/G27` 契约一致） |
| **小窗口补回后预检超限** | 压缩基于旧 tail 测量（且 `userTrail` 可能吃掉余量），补回长目标后最终请求越线，lifecycle 预检直接返回 `context_overflow` 不走供应商溢出重试 | T9 显式验证放得下与超限两类结果，保证不发送超限请求、不打转 | 若未来要求小窗口下压缩必须主动缩减保留历史为长目标留空间，需在后续迭代调整压缩候选计量，本轮保持 KISS 不改压缩器 |
