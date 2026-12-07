# Goal 模式优化

本议题于 2026-12-03 登记，2026-12-04 调整为两项、按顺序推进；2026-12-07 结合 `code-cli/` 多个参考项目调研、Claude Opus 5.5 架构审阅与 Codex GPT-6.2 Sol（high）后端实施性审阅完成方案定稿，正式开启 `improve-1` 规划。来源是 [agent loop 加固](../2026-12-01-agent-loop-hardening/README.md) 议题中对参考项目 agent loop 机制的盘点和 `improve-3` 的讨论，以及 [goals 升级](../2026-10-13-goals-upgrade/06-overall-acceptance.md) 留下的完成核查遗留点。

## 范围说明

- **本议题总目标**：
  1. 解决单轮 Goal 续跑中途发生自动压缩后，目标原文与完成标准从有效上下文丢失的问题（并顺带修复子代理唤醒 Goal 前缀可能随可丢弃的 `subagent-status` 一起被关闭的交付缺口）；
  2. 优化 Goal 完成前的验收与独立审查机制，在坚持 KISS 与不过度设计的前提下，让主代理用好完成自审、Todo 对账和独立子代理核查后再结束 Goal。
- **不在本议题范围**：
  - 输出截断续写（已由 [agent loop 加固 improve-2](../2026-12-01-agent-loop-hardening/improve-2/00-discussion.md) 在 loop 层统一处理，Goal 只看 run 成败）；
  - 重型宿主裁判状态机（如 `UpdateGoal(complete)` 拦截提案、新增只读子代理角色、强制硬门禁）；
  - 清理 `GOAL_CONTINUATION_CORE`、`primary/base.md` 与 `UpdateGoal` 描述三处既有的文案重复（记为独立技术债，不捆绑本议题）。

## 轮次地图

| 轮次 | 开启日期 | 触发事件 | 内容 | 状态 |
|---|---|---|---|---|
| `improve-1` | 2026-12-07 | 首轮开启 | 压缩后通过现有 `ReminderProvider` 锚定持久化机制重新放回目标 | 已实施验收并合并 `main` |
| `improve-2` | 待定（`improve-1` 已闭环，可随时开轮） | 主动切割（与 `improve-1` 解耦，且依赖 `improve-1` 保证压缩后目标可见） | Goal 完成前验收与独立子代理审查（软性规则 + 复用 `generic` 子代理 + 轻量收尾 Grounding 提示） | 下一轮候选（方向与要点已定稿，暂未建目录） |

> 按分轮判据，本轮规划期不提前创建 `improve-2/` 目录；待 `improve-1` 完成实施并产出 `05-implementation-acceptance.md` 闭环后，基于本页「下一轮候选」与 `improve-1/02` §2.8 正式开启 `improve-2/`。

## `improve-1` 文档地图

| 文档 | 职责 | 状态 |
|---|---|---|
| [00-discussion.md](./improve-1/00-discussion.md) | 已确认决策、范围边界、Opus 5.5 审阅采纳清单 | 已定稿 |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | 基线现状诊断、代码锚点、既有文档对照与 SWE 审视 | 已定稿 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 架构方案、设计决策、分阶段实施、风险回滚与关键改动清单 | 已定稿 |
| [03-reference-projects.md](./improve-1/03-reference-projects.md) | `code-cli/` 下 8 个参考项目的做法对比与取舍 | 已定稿 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 测试策略、关键场景、回归清单、发布门与对抗性审查 | 已定稿 |
| [05-implementation-acceptance.md](./improve-1/05-implementation-acceptance.md) | 本轮实施完成后的技术验收报告（对照 `02` / `04` 与评审/端到端证据） | 已完成 |

### 模块级改进文档（双向链接）

- `goals` 模块视角精简规格：[docs/goals/improve-6/](../../goals/improve-6/01-current-state.md)（`01-current-state.md` / `02-change-spec.md` / `03-test-criteria.md`）

## 实施契约声明

- 本目录文档是交给**后续开发会话或开发者**的执行契约，规划会话不直接改代码；
- 实施阶段按 `improve-1/02-optimization-plan-and-change-scope.md` 改代码、按 `improve-1/04-test-and-acceptance.md` 自测验证，实施中不回写 `02` 的关键改动清单进度；
- 开发完成后，另起验收会话对照 `02` 与 `04` 产出 `improve-1/05-implementation-acceptance.md`。

---

## 下一轮候选：`improve-2`（完成前验收与独立子代理审查）

> 本节沉淀 2026-12-07 已与用户对齐、并经 Claude Opus 5.5 与 Codex GPT-6.2 Sol（high）双模型审阅修订的方案蓝图，供 `improve-1` 闭环后直接开轮使用。

### 核心定位（KISS 软性规则路线）

- **不做**宿主层的硬裁判状态机，**不新增**只读权限子代理角色，仍由主代理自行调用 `UpdateGoal(complete)` 正式结束 Goal；
- **依靠软性规则 + 现有子代理能力**：在主代理派发审查子代理前、以及调用 `UpdateGoal(complete)` 前，均可进行自查与验证；非平凡任务在结束前派 1 个或多个独立子代理（不限制角色，复用现有 `generic` 即可）进行独立审查与实测，通过后再由主代理结束 Goal。

### 已对齐的设计要点

1. **规则落点与 Token 控制**：
   - 权威规则只增补在常驻静态的 `packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md` `## Goal mode` 节（静态前缀稳定后可复用 Prompt Cache、永不被压缩），净增量严格控制在 **150–250 tokens** 以内；
   - 不扩写每轮持久化的 `GOAL_CONTINUATION_CORE` 与 `UpdateGoal` 工具描述（最多各补半句指向 Goal mode 的独立审查），三处既有的文案重复记为后续技术债，不捆绑清理；
   - 修改 `base.md` 后必须从仓库根目录执行 `pnpm --filter ohbaby-agent run prompt:generate` 同步 `packages/ohbaby-agent/src/core/system-prompt/prompts/templates.generated.ts`，并用 `prompt:check` 与 `__tests__/prompt-assets.unit.test.ts` 锁定行为（不必把整段文案复制进测试）。
2. **完成自审补充（吸收 `codex` 精华，只补空白不重复）**：
   - `base.md` 已有逐条对证据、防缩水、清理测试残留和 Todo 对账，仅补强两条核心准则：**“默认视为未证明（unproven by default）”** 与 **“绿灯测试只有确认覆盖到本次改动与需求才算数”**；
   - 清理工作区/scratch 测试残留明确放在调用 `UpdateGoal(complete)` **之前**完成。
3. **独立子代理审查契约（复用 `generic`，堵住实坑）**：
   - **触发范围**：非平凡 Goal（多文件改动、核心逻辑/API/架构调整、长周期任务或明确验收标准）建议/要求派 1 个或多个独立子代理审查；1–2 步简单改动可直接自审收口；
   - **禁止使用 `"read-only"` 措辞**（会与 `subagents/base.md`「Read-only tasks must not write anywhere, including scratch」直接冲突，导致子代理不敢跑测试或写临时脚本）：规定派发措辞为「仅做验证与审查，**严禁修改项目文件或顺手修复问题（report, don't fix）**；可运行现有测试/构建，但构建/测试生成物不得静默改动被审工作区——能定向输出则走指定 scratch 前缀并在返回前清理，不能隔离时报告 `PARTIAL`」；
   - **目标与完成标准必须原文照抄**（必要时先调 `GetGoal` 取原文），严禁主代理转述缩水，且**不得把主代理自测结果或“已通过”的断言传给审查子代理**（防锚定与确认偏误）；
   - **审查期间不修改被审查的文件**；
   - **结果闭环**：要求子代理给出实证（文件锚点或执行命令与观察输出）及 `PASS` / `FAIL` / `PARTIAL` 结论。`FAIL` 则修复复审；`PASS` 则主代理核验报告实证后收口；`PARTIAL` 不等同于 `PASS`，先判断是否可补测或换方式验证，确属外部环境/权限或产物隔离限制且核心已证实，再按目标要求决定阻塞上报或如实披露限制后收口；
   - **turn 预算软提示**：仅当子代理结果需要**另起一次唤醒 Run** 时才会经 `admitTurnInBoundary` 多消耗 1 个 Goal turn（若结果交付给仍活跃的父 Run 则不另计）；提醒主代理在剩余预算还够至少一次唤醒时尽早启动审查，若预算不足以支撑唤醒，则认真自审后决定是否 `complete`，并如实说明未执行独立子代理审查。
4. **`UpdateGoal(complete)` 轻量收尾 Grounding 提示**：
   - **只改工具返回 `note`，不动 UI 通知**：在 `packages/ohbaby-agent/src/goals/service.ts:565-577` 的 `complete` 返回 `note` 中保留 `"Goal completed."` 开头（兼容 `goal-execution.integration.test.ts:937` 与 `goals/tools.unit.test.ts:75-83`，且确保 `cleared` 元数据不变），后补一句简短 Grounding 提示：仅基于本会话已有工具结果与验证证据简洁总结最终结果与未验证限制，不要开始新工作或做进一步修改（**不写**“不再调用工具”，**不增加**其他硬性拦截）；`adapters/ui-inprocess.ts:1170` 与 `composition.ts:1628` 的 UI notice 文案保持原样。
5. **实测验证方向**：
   - 现有 `goals/goal-completion.real.e2e.test.ts` 使用模拟工具，不能证明真实 `generic` 派发与结果交付；`improve-2` 的反例验收用例（“单测全绿，但漏掉一条边界需求”）应走真实装配，并补一条断言验证收尾 Grounding 提示真实进入下一次模型请求。
