# 讨论记录与已确认要点（`improve-1`）

> 2026-12-07 与用户讨论定稿，并吸收 Claude Opus 5.5 架构审阅与 Codex GPT-6.2 Sol（high）后端实施性审阅意见。正式分析与设计见 `01`–`04`。

---

## 1. 背景与动机

当前 Goal 模式下，权威目标（`<untrusted_objective>`）与完成标准（`<untrusted_completion_criterion>`）只在每个续跑 Run 开头写入一次持久化 user 消息（`renderGoalTurnPrompt`）。当单轮续跑步数很长、在 Run 中途触发自动压缩时，开头那条 Goal 消息会被标记为 `compacted` 移出有效历史。（注：手动 `/compact` 在活跃 Goal Run 运行期间会被并发控制直接拒绝，仅能在空闲时执行，之后 `/goal resume` 会以新 Run 正常开场。）

此外，后端审阅还发现一个现存交付缺口：子代理结果唤醒时目前把 Goal 前缀拼在可被 `dismissObservations` 关闭的 `subagent-status` 消息正文里，导致存在待交付子代理结果时，Goal 前缀可能在首个 LLM 请求前被丢弃。

压缩后的摘要只保留模型对目标的转述，且 `agent-loop-hardening improve-3` 已明确把 Goal 续跑消息排除在 `<earlier_user_messages>` 用户消息轨迹之外。因此，本轮（`improve-1`）的目标是：**在现有上下文组装与 Prompt Cache 机制内，让 Goal 模块在压缩导致目标不可见时精准补回权威目标，并统一子代理唤醒的独立 `goalReminder` 通道，保证目标不丢失、不误发、不重复**。

---

## 2. 已确认：目标与范围

| 决策项 | 已确认结论 |
|---|---|
| 轮次划分 | 分两轮推进：`improve-1` 解决压缩后补回 Goal（含子代理唤醒 Goal 输入统一）；`improve-2`（下一轮候选）解决完成前验收与独立子代理审查，待 `improve-1` 验收闭环后正式开轮。 |
| 恢复机制 | 复用现有 `ReminderProvider` 锚定持久化机制，新增 `goal` provider（`audience: "primary"`），仅负责压缩后目标不可见时的补回；**不取代**原有每轮续跑的持久化 user 消息通道。 |
| 上下文结构与 KV Cache | 严格遵守现有 `ContextManager` 上下文组装与 `arrangeReminderHistory` 锚定逻辑，不破坏压缩后的结构前缀，不新增临时插槽，保持高 Prompt Cache 复用的结构前提。 |
| 触发闸门与短路顺序（双模型审阅修正） | 先检查 `context.runId` 存在且有效历史中存在最新 active `compactionId`（未压缩步骤直接短路，省去不必要的同步 SQLite owner 查询），再通过 `GoalService.activeGoalForRun(sessionId, runId)` 限定为**当前 Goal 自己的活跃 Run**。普通用户 Run（如刚调完 `CreateGoal` 或续跑间隙的用户提问）绝不误触发。 |
| 可见性判定与来源隔离（双模型审阅修正） | 仅扫描 `[...context.history, ...context.protectedInputs]` 中 `role === "user"`、非摘要消息的 active `text` part；且对带 `runtimeInput` 的消息**按来源限定**：仅认可独立的 `goal-reminder:<runId>`，**绝不把 `subagent-result`、普通 `background-task-result` 或 `subagent-status` 正文当作权威 Goal**。扫描匹配与渲染共用 `goals/injection.ts` 拆出的同一标签块函数。 |
| 子代理唤醒 Goal 输入统一（GPT-6.2 Sol 审阅修正） | `subagent-wakeup.ts` 改为复用 `runtime-opening.ts` 既有的独立 `goalReminder` 字段（写入 `goal-reminder:<runId>`），不再把 Goal 前缀拼进可能被关闭的 `subagent-status` 正文，不新增 runtime-input kind。 |
| 去重策略 | `kind: "snapshot"`，去重 `key` 仅包含 `goalId` 与最新 `compactionId`（不含 `turnsUsed`、`wallClockMs`）。同一次压缩至多保留一份**有效可见**提醒；若前次落盘因锚定 assistant 缺失/无投影而被隐藏，允许后续合法重试准备在同一 `compactionId` 下重新补发到新锚点；二次压缩淘汰旧提醒后可再次补回。 |
| 放回正文内容 | 精简版：一句简短上下文压缩恢复说明 + 权威 `<untrusted_objective>`（及可选 `<untrusted_completion_criterion>`，带不可信数据声明与转义）+ `budgetLines()`（无预算时为空，达到 75% 自动带收敛提示）。**不放** `Progress … elapsed` 动态计时行，**不重复**整段 `GOAL_CONTINUATION_CORE`。 |
| Reminder 顺序 | 在 `REMINDER_ORDER` 中将 `goal` 置于 `mcp-catalog` 之后、`todo` 之前，压缩后先呈现目标再呈现未完成 Todo。 |
| 状态读取方式 | 在 reminder 路径只使用同步只读的 `GoalService.activeGoalForRun`（内部调用 `peekSnapshot` 与 `isExecutionCurrent`），严禁调用触发懒重建与 `active → paused` 归一化的异步 `getSnapshot`。 |
| 模块级文档 | 在 `docs/goals/improve-6/` 下同步产出模块级精简文档（`01-current-state.md` / `02-change-spec.md` / `03-test-criteria.md`），与本议题文档双向链接。 |
| 关键改动清单 | 用户明确要求在 `02` 中提供大致的「关键改动清单」（承重项标符号与行号快照，不追求逐行精确，非进度表）。 |

---

## 3. 已确认：边界（不做的事）

| 项 | 归属 / 理由 |
|---|---|
| Goal 完成前的软性验收规则、独立子代理审查、`UpdateGoal(complete)` Grounding 提示 | 归入 `improve-2`（已定稿蓝图记于根 `README.md` 与 `02` §2.8），本轮不动。 |
| “目标内容变化也通过 reminder 补发”触发条件 | 本轮不做。`replaceGoal` / `pause` / `cancel` / `complete` 均调用 `invalidate()` 递增 `executionEpoch` 并中止旧 ticket，不会在同一 Goal Run 内出现目标文本变更。 |
| 修改 `core/context/user-trail.ts` | 本轮不做。`user-trail` 已排除带 `displayText` 的 Goal 续跑消息以及 `synthetic: true` 的 reminder，与本方案天然无冲突。 |
| 新增 `opencode` 式 `index=1` 临时插槽或 `codex` 式压缩 Pin 保留 | 已否决。会破坏现有统一 reminder 恢复通道或引入过高偶然复杂度。 |
| 清理 `GOAL_CONTINUATION_CORE`、`primary/base.md`、`UpdateGoal` 描述三处既有重复文案 | 记为后续技术债，不在本轮清理。 |
| 修改 CLI / Web 展示或新增数据库 schema 迁移 | 本轮无状态模型、协议或 UI 变更。 |

---

## 4. 已确认：与关联议题及权威文档的关系

- **[System reminder 议题](../../2026-10-18-system-reminder/README.md)**：细化当年“Goal 不做成第七个 provider”的决议——**Goal 续跑驱动仍走原持久化 user 消息通道，不变成 reminder；新增的 `goal` provider 仅负责压缩后目标不可见时的只读补回**。
- **[Agent loop 加固 improve-3](../../2026-12-01-agent-loop-hardening/improve-3/00-discussion.md)**：保持 D2 结论不变，Goal 不进入 `<earlier_user_messages>` 用户消息轨迹，由 Goal 模块自己承接压缩后目标补回。
- **[goals 模块权威文档](../../../goals/architecture.md)**：原 `architecture.md` §四.1 假设“旧提醒被压缩没关系，下一轮再重新生成”，本轮补齐“同轮压缩后剩余步骤立即补回”的空窗；同步在 `docs/goals/improve-6/` 记录增量规格，并微调 `primary/base.md` `## Goal mode` 中关于 reminder 出现时机的半句说明。

---

## 5. 参考项目

本轮综合调研了 `code-cli/` 下的 8 个参考项目（`kimi-code`、`opencode`、`codex`、`ZCode`、`minimax-code`、`claude-code`、`deepseek-harness`、`Step-Code`）及 `pi`。`improve-1` 主要借鉴 `kimi-code`（压缩后自动补发精简目标、保前缀缓存）与 `opencode`（按 `<untrusted_objective>` 块扫描判可见性、精简提醒正文）的思想，并按 `ohbaby-agent` 现有 `ReminderProvider` + `arrangeReminderHistory` 体系落地。完整对比见 [03-reference-projects.md](./03-reference-projects.md)。

---

## 6. 确认与评审记录

- 2026-12-06：确认 `improve-1` 走现有 `ReminderProvider` 锚定持久化方向，确认 `improve-2` 走软性规则 + 复用 `generic` 子代理方向。
- 2026-12-07：完成 Claude Opus 5.5 架构审阅（Pi 会话 `goal-opt-opus-review-20261207`）与 Codex GPT-6.2 Sol（high）后端实施性审阅（Pi 会话 `goal-opt-gpt62-backend-review-20261207`），全部硬伤修正与后端阻塞项已纳入本轮文档定稿。
