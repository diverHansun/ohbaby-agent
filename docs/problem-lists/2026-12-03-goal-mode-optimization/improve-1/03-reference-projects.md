# 3. 优秀项目借鉴（`improve-1`）

本文件记录对上级目录 `/Users/hansun025/Projects/code-cli/` 下 8 个参考项目（及 `pi` 补充对照）的源码调研结果，说明 `improve-1`（压缩后重新放回 Goal）的采纳、改造与拒绝理由，并附带沉淀供 `improve-2` 使用的参考脉络。

---

## 3.1 借鉴来源

| 项目 | 本地路径 | 调研范围 |
|---|---|---|
| `kimi-code` | `/Users/hansun025/Projects/code-cli/kimi-code` | `features/goal/injection/goalInjection.ts`、`features/reminder/reminderService.ts`、`agent/fullCompaction/fullCompactionService.ts`、`goal-active-reminder.md`、`goal-active-sparse-reminder.md` |
| `opencode` | `/Users/hansun025/Projects/code-cli/opencode` | `packages/core/src/plugin/goal.ts`、`plugin/goal/reminder.txt`、`session/model-request.ts`、`session/history.ts` |
| `codex` | `/Users/hansun025/Projects/code-cli/codex` | `codex-rs/core/src/context/world_state/additional_context.rs`、`core/src/compact.rs`、`ext/goal/templates/goals/continuation.md` |
| `Step-Code` | `/Users/hansun025/Projects/code-cli/Step-Code` | `core/compaction/live-context/stable-notices.ts`、`features/step-tasks-context.ts`、`features/step-plan.ts`、`features/step-schedule.ts` |
| `minimax-code` | `/Users/hansun025/Projects/code-cli/minimax-code` | `turn-system/compaction/compat.ts`、`tool-result-archiver.ts`、`agent-modules/goal/src/continuation.ts`、`verification/` |
| `claude-code` | `/Users/hansun025/Projects/code-cli/claude-code` | `services/compact/compact.ts`、`utils/attachments.ts`、`services/goal/prompts.ts`、`AgentTool/built-in/verificationAgent.ts`、`constants/prompts.ts` |
| `ZCode` | `/Users/hansun025/Projects/code-cli/ZCode` | `runtime/methods/compact-active.ts`、`target-completion-verification.ts`、`contracts/src/tools/target.ts` |
| `deepseek-harness` (`dsh`) | `/Users/hansun025/Projects/code-cli/deepseek-harness` | `packages/goal/goal-round-driver/`、`packages/goal/tool-goal/`、`packages/core/system-prompt/`、`packages/context/agent-instructions/` |
| `pi` | `/Users/hansun025/Projects/code-cli/pi` | `packages/coding-agent/src/core/system-prompt.ts`、`examples/extensions/`（核心无内置 Goal / 验证机制） |

---

## 3.2 可借鉴点（聚焦 `improve-1`）

| 项目 | 做法 | 为何相关 | `ohbaby-agent` 取舍 |
|---|---|---|---|
| `kimi-code` | `AgentReminderService` 包裹 `full-compaction`，压缩后立即通过 reminder 机制重新注入 Goal，且只追加到尾部、不改写旧前缀以保护 KV Cache；按需切分 Full / Sparse 模板避免每轮重复塞大段规则 | 与 `ohbaby-agent` 现有 `prepareStepUnlocked` 压缩后重跑 `collectReminders` + 锚定持久化的架构最契合 | **Adopt（核心思路）**：复用现有 `ReminderProvider` 锚定持久化，压缩后仅补回精简版（untrusted 块 + 预算行），不重复大段 `GOAL_CONTINUATION_CORE` |
| `opencode` | 用统一函数生成 `<untrusted_objective>` 块（含转义与不可信数据声明），发请求前扫描 `user` 消息判断是否还能看到该块，看得到就跳过（天然去重） | 解决了“什么时候算目标已经看不到了”以及“怎么避免与续跑消息/唤醒消息重复”两个核心问题 | **Adapt**：采纳“共用块函数 + 仅扫 `user` 非摘要文本判可见性”；拒绝其 `index=1` 临时插槽写法，改走 `ohbaby-agent` 原生锚定持久化 |
| `Step-Code` | `StableContextNotices` 通过把已注入的 notice 钉在原始边界位置不动，保证压缩后的后续步骤命中 KV Cache | 印证了“一旦插入就钉死在原位置、不在后续步反复移动或重写”对长任务缓存命中率的决定性作用 | **Adopt（已具备等价机制）**：`ohbaby-agent` 现有的 `arrangeReminderHistory` 锚定机制天然具备同等前缀稳定性，直接复用即可 |
| `minimax-code` / `claude-code` | 压缩后通过持久化结构化附件/附录恢复易丢状态，避免每轮重新计算漂移 | 佐证了“压缩后一次性持久化恢复”比“每步临时动态拼接”更利于缓存稳定与回放可观测 | **Adopt（方向一致）**：复用 `persistReminders` 落盘锚定 |

---

## 3.3 明确不借鉴（避免误用与过度设计）

| 项目做法 | 不借鉴的原因 |
|---|---|
| `opencode` 在 `messages[1]`（摘要后）做 Ephemeral 临时插入 | ① 需要给 `ContextManager` / `serializer` 单独开 Goal 专属插槽，与现有 `todo` / `skill-usage` 等统一走 `collectReminders` 的恢复体系分裂；② 当 Goal 中途变更或完成导致 `index=1` 内容变化/消失时，会击穿摘要后的整段 Prompt Cache，不如锚定在当前步尾部稳定。 |
| `codex` 在压缩时直接 Pin 保留原 Goal 消息 + 维护 `WorldStateBaseline` 与并发修改补挂 | `ohbaby-agent` 目前没有 `WorldStateBaseline` 体系，为了 Goal 单独改造 `compaction-policy.ts`、`findCutPoint` 和压缩提交事务的改动面过大，属于典型过度设计（违背 KISS）。 |
| `dsh` / `ZCode` / `Step-Code` / `claude-code` 压缩内完全不补回 Goal、仅靠下一轮续跑重发 | 这正是 `ohbaby-agent` 当前存在的问题——无法覆盖单轮多步中途压缩的剩余步骤。 |
| `minimax-code` 10 阶段 Host-Owned 独立验证状态机 / `ZCode` 每轮结束强制调用独立 Verifier | 属于 `improve-2` 范畴且明显过重；用户已明确 `improve-2` 走 `codex` + `claude-code` 风格的轻量软性规则 + 复用 `generic` 子代理路线。 |

---

## 3.4 对 `02` 方案的直接影响

1. **复用 `ReminderProvider` 锚定持久化**（`02` §2.2）：结合 `kimi-code` 压缩后重注与 `ohbaby-agent` 既有 `todo.ts` / `arrangeReminderHistory` 骨架，零新增基础设施。
2. **共用 `renderGoalUntrustedDataTags` + 仅扫 `user` 非摘要文本**（`02` §2.2、§2.3）：吸取 `opencode` 按规范化标签块判可见性的做法，并结合 `ohbaby-agent` 仓库测试夹具含 `<untrusted_objective>` 的现实收紧扫描范围。
3. **精简正文（无 `Progress`、无 `GOAL_CONTINUATION_CORE`）**（`02` §2.2）：吸取 `kimi-code` 精简提醒与 `opencode` `reminder.txt` 思路，避免补回消息膨胀上下文或带入过时计时。
4. **为 `improve-2` 预留清晰脉络**：`codex` `continuation.md`（举证倒置 + 绿灯需覆盖改动）、`claude-code` `verificationAgent` / `prompts.ts:380`（信息隔离传参 + 实证格式 + 闭环）与 `dsh` `wrapup.ts`（轻量 Grounding 收尾提示）已登记于根 [README.md](../README.md) 供下一轮开轮使用。
