# Goals improve-6：现状与问题摘要（压缩后目标补回）

> 本页是 [Goal 模式优化 improve-1](../../problem-lists/2026-12-03-goal-mode-optimization/improve-1/01-problem-analysis-and-current-state.md) 在 `goals` 模块视角的精简投影。基线 commit：`c8dd4db7`（2026-12-07）。

---

## 1. 模块当前职责与结构

`packages/ohbaby-agent/src/goals/` 负责单 session 的长任务状态机（`GoalStore`）、续跑编排（`driveGoal` / `GoalService`）、文本渲染（`injection.ts`）与 4 个内置工具（`tools.ts`）。前序演进见 [goals-duty.md](../goals-duty.md)、[architecture.md](../architecture.md) 与 [improve-5/architecture.md](../improve-5/architecture.md)。

当前 Goal 目标进入上下文的三条通道：
1. 普通续跑 Run 开头：`GoalService.admitTurnInBoundary` 调用 `renderGoalTurnPrompt` 生成持久化 `user` 消息；
2. 子代理结果唤醒：`subagent-wakeup.ts:228-238` 将 `goalTicket.modelText` 拼入可被 `dismissObservations` 关闭的 `subagent-status` 正文；
3. 后台任务结果唤醒：`runtime-opening.ts:41-47` 写入独立的 `sourceId = goal-reminder:${runId}` `protectedInputs`。

---

## 2. 为什么需要优化

- **问题表现 1（同 Run 自动压缩丢目标）**：当单轮 Goal 续跑步数较多、中途触发自动压缩时，开头那条 Goal user 消息会被标记为 `compacted` 移出有效历史。此后本轮剩余步骤里上下文只剩摘要对目标的转述，缺少权威的 `<untrusted_objective>` 与 `<untrusted_completion_criterion>` 原文。（注：手动 `/compact` 在活跃 Run 期间被拒绝，空闲执行后 `/goal resume` 会走新 Run 正常开场。）
- **问题表现 2（子代理唤醒 Goal 前缀可能被关闭）**：当存在待交付子代理结果时，`continuation-coordinator.ts:73-88` 会调用 `dismissObservations` 关闭尚未发送的 `subagent-status`，把拼在其正文里的 Goal 前缀一并隐藏。
- **根因**：
  1. `core/context/user-trail.ts` 已按 `agent-loop-hardening improve-3` 决议将 Goal 续跑消息排除出 `<earlier_user_messages>`，明确把压缩后目标补回留给 Goal 侧；
  2. 原设计（`architecture.md` §四.1）仅依赖“下一轮续跑再重新生成”，未覆盖同轮自动压缩后的剩余步骤；
  3. `subagent-wakeup.ts` 未复用 `runtime-opening.ts` 既有的独立 `goalReminder` 字段。

---

## 3. 受影响的既有模块设计文档

- [goals-duty.md](../goals-duty.md) Duty 4（提醒渲染）与 Non-Duty 4（上下文组装边界）：职责边界不变，新增面向压缩恢复的纯函数渲染输出；
- [architecture.md](../architecture.md) §四.1（与自动 compact 的交互）：原“旧提醒被压缩掉没关系，下一轮再生成”的假设需补充“同轮自动压缩后通过锚定 reminder 补回”机制；
- [improve-5/architecture.md](../improve-5/architecture.md)：续跑正文与展示分离的契约保持不变，本批补充同轮压缩后只读兜底通道，并统一子代理唤醒走独立 `goalReminder`。
