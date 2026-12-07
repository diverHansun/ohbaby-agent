# Goals improve-6：测试与验收标准

> 本页是 [Goal 模式优化 improve-1/04](../../problem-lists/2026-12-03-goal-mode-optimization/improve-1/04-test-and-acceptance.md) 在 `goals` 模块视角的精简验收清单。完整用例表、回归清单与红队审查见总验收文档。

---

## 1. 模块测试策略

1. **纯函数、转义与 `activeGoalForRun` 契约（`goals/injection.unit.test.ts` & `goals/service.unit.test.ts`）**：锁定 `renderGoalUntrustedDataTags` 仅转义值（含 `& < >` 样本）、`renderGoalCompactionReminder` 去 `Progress` 留 `budgetLines`，以及 `activeGoalForRun(sessionId, runId?)` 全部短路与边界分支。
2. **Provider 闸门、来源隔离与去重（`services/reminder/goal.unit.test.ts` & `reminder.unit.test.ts`）**：锁定先查 `compactionId` 短路（不触碰回调）、`activeGoalForRun` 闸门、排除真实 `buildRuntimeInputMessage` 构造的 `subagent-result` 伪命中、真实 `renderReminderText` 包装落盘回读自命中、失败锚点同 `compactionId` 重发、二次压缩、子代理隔离与 `REMINDER_ORDER` 位于 `todo` 前。
3. **真实装配端到端集成（`adapters/goal-context.integration.test.ts` & `adapters/ui-inprocess/subagent-wakeup.integration.test.ts`）**：
   - 拆分为 **自动压缩同 Run 补回（T8a）**（验证开场被压掉、下步恰 1 份补回、再下步无新落盘且结构前缀稳定，彻底防住 collector 吞异常静默失效）与 **手动 `/compact` 并发拒绝/空闲恢复（T8b）**，拆分 `I16` 既有统计口径；
   - 补真实子代理唤醒交付测试：即使 `subagent-status` 被关闭，首条模型请求仍看到 `goal-reminder:<runId>` 中的完整 Goal 且无额外压缩补发；
   - 补小窗口 + 长目标两类结果边界测试（T9）：放得下时成功且只补一份；超限时 lifecycle 预检明确返回 `context_overflow`，不发超限请求，不打转。

---

## 2. 发布门检查命令（仓库根目录执行）

- `pnpm exec vitest run packages/ohbaby-agent/src/goals packages/ohbaby-agent/src/services/reminder packages/ohbaby-agent/src/core/context packages/ohbaby-agent/src/adapters/goal-context.integration.test.ts packages/ohbaby-agent/src/adapters/goal-execution.integration.test.ts packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-wakeup.integration.test.ts tests/unit/adapters/ui-runtime/composition.unit.test.ts`
- `pnpm --filter ohbaby-agent run prompt:check`
- `pnpm --filter ohbaby-agent run typecheck`
