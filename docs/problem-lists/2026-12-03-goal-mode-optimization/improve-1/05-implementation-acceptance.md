# 5. 实施验收记录（`improve-1`）

> 验收日期：2026-12-07。基线 commit：`c8dd4db7`。开发分支：`feat/goal-mode-optimization-improve-1`。
>
> 本验收对照 [02-optimization-plan-and-change-scope.md](./02-optimization-plan-and-change-scope.md)、[04-test-and-acceptance.md](./04-test-and-acceptance.md) 与 [docs/goals/improve-6/02-change-spec.md](../../../goals/improve-6/02-change-spec.md) 完成独立 diff 检查、双模型评审（Codex `gpt-6.2-sol` high 实施 + Claude `claude-opus-5-5` high 评审裁决「确认可合并」）、自动化发布门验证与内置浏览器视觉端到端交互测试。

---

## 5.1 验收结论

**通过（确认可合并至 `main`）。**

- Stage 1 与 Stage 2 全部承重改动已按契约完整落地，无遗漏、无超范围修改；
- 未触碰 `core/context/user-trail.ts`、压缩器余量预留算法、手动 `/compact` 并发规则，也未混入 `improve-2`；
- 无关未追踪目录 `docs/problem-lists/2026-12-05-session-memory-and-recall/` 保持原样未纳入提交。

---

## 5.2 实际实施与规划差异核对

| 维度 | 规划要求（`02` / `improve-6/02`） | 实际实施 | 差异与说明 |
|---|---|---|---|
| 数据结构与持久化 | 无 DB schema 迁移，无 SDK/UI 协议变更 | 完全一致 | 零偏差 |
| Goal 渲染与转义 | `goals/injection.ts` 拆出 `renderGoalUntrustedDataTags`（仅转义值）与 `renderGoalCompactionReminder`（去 `Progress`、留 `budgetLines`） | 已在 `goals/injection.ts` 实现并经 `goals/index.ts` 导出 | 零偏差 |
| 活跃 Run 判定收口 | `GoalService.activeGoalForRun(sessionId, runId?)` 同步只读（仅 `getTicketForRun` + `isExecutionCurrent` + `peekSnapshot`），保契约收口 `composition.ts` 三处判定 | 完全一致，三处原有返回契约（`undefined` / `null` + 子代理覆盖 / `{}` + `deliveryGoalId`）100% 保持 | 零偏差 |
| Reminder Provider | `services/reminder/goal.ts`：`type: "goal"`, `kind: "snapshot"`, `audience: "primary"`，先 `runId` 与 `latestCompactionId` 短路，再 `activeGoalForRun`，扫描排除非 `goal-reminder:` 的 `runtimeInput`，插入 `REMINDER_ORDER` 中 `mcp-catalog` 与 `todo` 之间 | 完全一致（75 行清晰实现） | 零偏差 |
| 子代理唤醒独立交付 | `subagent-wakeup.ts` 改经 `runtime-opening` 独立 `goalReminder` 写入 `goal-reminder:<runId>` | 已在 `subagent-wakeup.ts` 实现，`SubagentWakeupSubmission` 补 `goalReminder?: string` | 零偏差 |
| 静态提示词与文档 | `primary/base.md` L80 补半句说明并同步 `templates.generated.ts`；`docs/goals/architecture.md` 补索引导语 | 全部完成，且 `prompt:check` 通过 | 零偏差；另据评审反馈顺手修正 `04` §4.4 与 `improve-6/03` 中 `tests/unit/adapters/ui-runtime/composition.unit.test.ts` 的路径前缀 |

---

## 5.3 验证证据与发布门结果

### 1. 自动化测试与静态检查
- **Vitest 回归与新增测试（T1–T10 全覆盖）**：
  - `goals` / `services/reminder` / `core/context` 单测：474 passed；
  - `goal-context.integration.test.ts`、`goal-execution.integration.test.ts`、`subagent-wakeup.integration.test.ts`：59 passed；
  - `tests/unit/adapters/ui-runtime/composition.unit.test.ts`：41 passed；
  - `prompt-assets.unit.test.ts` 通过；合跑总计 591 passed（2 项真实供应商测试默认跳过）；
  - 撤线变异验证：临时撤掉接线时 T5、T8a 与两条 T9 均按预期失败，排除假绿。
- **静态与构建发布门**：
  - `pnpm --filter ohbaby-agent run prompt:check`：通过；
  - `pnpm --filter ohbaby-agent run typecheck`：通过；
  - `pnpm run lint`：0 错误；
  - `pnpm run format:check`：全部匹配文件符合 Prettier 规范；
  - `pnpm build`（全仓 6 个包 + `ohbaby-web` + `ohbaby-cli`）：构建成功。

### 2. 独立架构与代码质量评审（Claude Opus 5.5 High）
- 裁决：**「确认可合并」**。
- 确认项：`goal.ts` 短路顺序与 `runtimeInput` 来源隔离无绕过、失败锚点重发与二次压缩正确、`activeGoalForRun` 三处收口契约等价、`subagent-wakeup` 与 `runtime-opening` / `background-task-inputs` / `filterModelHistory` 自洽、T1–T10 无假绿。
- 3 条非阻断建议记录：
  1. `04` §4.4 中 `composition.unit.test.ts` 路径多写前缀 → **已当场修正**；
  2. `activeGoalForRun` 中 `snapshot.goalId === ticket.goalId` 属防御性冗余（保留无害，不删）；
  3. `T5` 的 `exhaustBudget` 分支未来可补充 `goal-reminder:` 不应存在的负向断言（非阻断）。

### 3. 内置浏览器视觉端到端交互测试
- 以完整编译产物 `packages/ohbaby-cli/dist/bin.js serve` + 独立临时 `OHBABY_HOME` + 本地脚本化 LLM 服务端启动真实 `ohbaby-web`，在 Orca 内置浏览器中实测并截图核验：
  - 空会话打开 `/goal` 面板：正确显示 `No active session for goal commands.` 且按钮禁用；
  - 创建活跃会话后执行 `/goal Keep Cedar in TypeScript; never replace it with Rust.`：面板正常创建 Goal，对话区以 `displayText` 展示目标，真实执行 `read` 工具与 `UpdateGoal(complete)` 收尾，未压缩场景下零重复注入（`objectiveCount=1`, `restoredBanner=false`），完成后 Goal 状态干净清空；
  - 空闲状态打开 `/compact` 对话框（`10,133 / 1,000,000 · 1%`）点击 `Compact session`：页面无报错，正常提示 `Nothing to compact`。

---

## 5.4 SWE 质量评估

这批改动非常干净，把复杂度压在了最小边界内：
- **依赖方向正确**：`services/reminder/goal.ts` 只依赖窄同步回调和 `goals/injection.ts` 纯函数，不直接耦合 `GoalService` 实现；`goals` 模块仍完全不依赖 `core/context` 与 `services/reminder`；
- **信息隐藏与 KISS**：直接复用既有 `ReminderProvider` 锚定持久化与 `runtime-opening.ts` 既有的 `goalReminder` 字段，没有新增消息 kind、没有新增注入子系统、没有破坏 `ContextManager` 组装与前缀稳定；
- **代码工艺与测试密度匹配风险**：`goal.ts` 仅 75 行，短路顺序显式避开未压缩步的同步 SQLite owner 查询；测试精准对准静默吞异常、子代理结果冒充、唤醒被 `dismissObservations` 误杀、失败锚点重发与小窗口预检超限等真实风险点。

---

## 5.5 重要文件修改清单

- 核心实现：`packages/ohbaby-agent/src/goals/injection.ts`、`packages/ohbaby-agent/src/goals/index.ts`、`packages/ohbaby-agent/src/goals/service.ts`、`packages/ohbaby-agent/src/services/reminder/index.ts`、`packages/ohbaby-agent/src/services/reminder/goal.ts`、`packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts`、`packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-wakeup.ts`、`packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md`、`packages/ohbaby-agent/src/core/system-prompt/prompts/templates.generated.ts`
- 测试覆盖：`packages/ohbaby-agent/src/goals/injection.unit.test.ts`、`packages/ohbaby-agent/src/goals/service.unit.test.ts`、`packages/ohbaby-agent/src/services/reminder/goal.unit.test.ts`、`packages/ohbaby-agent/src/services/reminder/reminder.unit.test.ts`、`packages/ohbaby-agent/src/core/system-prompt/__tests__/prompt-assets.unit.test.ts`、`packages/ohbaby-agent/src/adapters/goal-context.integration.test.ts`、`packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-wakeup.integration.test.ts`
- 文档同步：`docs/goals/architecture.md`、`docs/goals/improve-6/`、`docs/problem-lists/2026-12-03-goal-mode-optimization/`
