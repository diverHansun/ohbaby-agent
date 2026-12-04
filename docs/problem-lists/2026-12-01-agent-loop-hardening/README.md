# Agent Loop 加固

本议题于 2026-12-01 开启。目标是补上 ohbaby 核心 agent loop 在长任务里的几处短板：命名和术语表对不上、模型反复做同一个工具调用时没人管、输出被截断时整个 run 直接失败，以及 run 内部缺少让模型保持专注的手段。

起因：对照 deepseek-harness（dsh）、kimi-code、ZCode、pi 的 agent loop 之后发现，主干设计（step 循环、步间插话、溢出后压缩重试、Goal 续跑）和同类项目一致，但上面几处是多数同类项目已经处理、而 ohbaby 没有处理的。

开轮前的调研见 [问题总览与同类项目对比](overview-problems-and-references.md)。它只记事实和初步判断，不定方案，方案在各轮的 00 至 04 中讨论确定。

## 前置条件

[插话送达顺序](../2026-12-04-steer-delivery-order/README.md) 的 improve-1 已在 `25bf7946` 合入 main。输入抵达就持久化，首次登记携带它的模型请求时，在同一事务中确定它在历史中的位置。首次发送和重启回放都应保持“上一步回复 → 新输入 → 本步回复”的顺序；升级前的旧历史维持原状。

依赖它的地方：improve-2 / 00 §3.3、04 I3。improve-1 判断插话分界仍用请求记录的 `inputIds`，不依赖消息位置，旧会话也适用，不需要改。

## 轮次地图

问题按顺序分轮做。按 plan-code-improvement 的约定，后续轮次先登记为下一轮候选，等上一轮验收（05）后再建目录。improve-2、improve-3 应用户要求在 improve-1 验收前提前写好规划文档，实施仍按顺序排。

**improve-3 做的是 context 模块的事，和 agent loop 本身关系不大。** 起因是在本议题里发现的"run 内模型忘了用户要求"，所以问题和验收记在这里；实际改动落在 `packages/ohbaby-agent/src/core/context/`，模块视角的文档在 `docs/core/context/improve-9/`，与本议题双向链接。agent loop 不加新步骤。

| 轮次 | 开启日期 | 触发 | 范围 | 状态 |
|---|---|---|---|---|
| improve-1 | 2026-12-01 | 首轮 | turn/step 命名纠正；重复调用提醒；删除 `doomLoop` 配置、`LifecycleConfig` 钩子和 `AgentRunResult` 死字段 | [已验收](improve-1/05-implementation-acceptance.md) |
| improve-2 | 2026-12-03 | 主动切割（用户要求提前规划） | 回复撞上输出上限时，不论有正文、带工具调用还是没有正文，都紧跟一条系统通知让模型接着做，连续 3 次才失败；规则只在 lifecycle，所有 agent 实例共用，Goal 不另做处理；连续续写的几段拼接成最终正文，子代理失败时也交回已写出的正文；输入超窗被拒绝时压缩重试原步，生成中填满窗口时保留半篇，压缩后续写。2026-12-04 由"有正文的记为成功"改为统一续写 | [已验收](improve-2/05-implementation-acceptance.md) |
| improve-3 | 2026-12-03 | 主动切割（用户要求提前规划） | 压缩时保留用户消息轨迹：已压缩部分里用户亲口说的话，从新到旧取、总量最多 20K、按时间展示；缺本 run 起始要求时补上；扩写摘要前言作为续接说明。改动落在 context 模块。2026-12-04 按 Neon、Astra 审查修订 | [已验收](improve-3/05-implementation-acceptance.md) |
| improve-4 | 2026-12-04 | 前三轮验收后的四项跟进 | 仅实施 P3，调整重复工具调用提醒。P1 留待后续调研，P2 按实观察，P4 保留现有兜底 | [P3 已验收](improve-4/05-implementation-acceptance.md) |

原先占用第四轮编号的另一个候选（Goal 目标进入用户消息轨迹）已于 2026-12-04 取消：Goal 是大方向、很少改，有自己的通道，不进轨迹。压缩后重新放回目标改由 Goal 模块负责，见 [Goal 模式优化](../2026-12-03-goal-mode-optimization/README.md)。

## 文档地图

| 文档 | 内容 |
|---|---|
| [问题总览与同类项目对比](overview-problems-and-references.md) | ohbaby 的循环结构、开轮时的痛点与参考项目，以及前三轮验收后新增的四个问题（§7） |
| [improve-1 / 00 讨论记录](improve-1/00-discussion.md) | 本轮已确认的决定 |
| [improve-1 / 01 现状与问题](improve-1/01-problem-analysis-and-current-state.md) | 命名、重复调用、没人用的配置和接口的现状与代码锚点 |
| [improve-1 / 02 方案与改动面](improve-1/02-optimization-plan-and-change-scope.md) | 交给实施会话的契约：Stage 1 改名，Stage 2 清理与重复调用提醒 |
| [improve-1 / 03 参考项目](improve-1/03-reference-projects.md) | dsh、kimi-code、ZCode、opencode 的重复调用检测与取舍 |
| [improve-1 / 04 测试与验收](improve-1/04-test-and-acceptance.md) | 验收契约 |
| [improve-1 / 05 实施验收](improve-1/05-implementation-acceptance.md) | 实现、回归测试、真实模型结果和审查结论 |
| [improve-2 / 00 讨论记录](improve-2/00-discussion.md) | 本轮已确认的决定 |
| [improve-2 / 01 现状与问题](improve-2/01-problem-analysis-and-current-state.md) | 截断链路、通知能放的位置、下游消费结果的现状与代码锚点 |
| [improve-2 / 02 方案与改动面](improve-2/02-optimization-plan-and-change-scope.md) | 交给实施会话的契约：Stage 1 上下文溢出，Stage 2 截断统一续写，Stage 3 下游 |
| [improve-2 / 03 参考项目](improve-2/03-reference-projects.md) | 七个参考项目在截断、续写、通知顺序上的做法与取舍 |
| [improve-2 / 04 测试与验收](improve-2/04-test-and-acceptance.md) | 验收契约 |
| [improve-2 / 05 实施验收](improve-2/05-implementation-acceptance.md) | 实现、回归测试、真实模型结果和审查结论 |
| [improve-3 / 00 讨论记录](improve-3/00-discussion.md) | 已确认的决定 D1 至 D9，含审查补充的细则 |
| [improve-3 / 01 现状与问题](improve-3/01-problem-analysis-and-current-state.md) | 压缩切点、摘要存储与渲染、容量检查、用户原话识别、起始要求传递的现状与代码锚点 |
| [improve-3 / 02 方案与改动面](improve-3/02-optimization-plan-and-change-scope.md) | 交给实施会话的契约：Stage 1 选取和渲染，Stage 2 接入压缩，Stage 3 渲染和前言，Stage 4 文档 |
| [improve-3 / 03 参考项目](improve-3/03-reference-projects.md) | codex、kimi-code、opencode、pi、claude-code 的原话保留与取舍 |
| [improve-3 / 04 测试与验收](improve-3/04-test-and-acceptance.md) | 验收契约 |
| [improve-3 / 05 实施验收](improve-3/05-implementation-acceptance.md) | 实现、回归测试、真实模型结果和审查结论 |
| [improve-4 / 00 讨论入口](improve-4/00-discussion.md) · [01 问题与归因](improve-4/01-problem-analysis-and-current-state.md) | 四个问题的证据、出现时间和待确认的选择 |
| [improve-4 / 02 方案](improve-4/02-optimization-plan-and-change-scope.md) · [03 同行源码](improve-4/03-reference-projects.md) · [04 验收](improve-4/04-test-and-acceptance.md) | 每个问题分别查了哪些项目、建议怎么做、怎么验证 |
| [context improve-9](../../core/context/improve-9/01-current-state.md) | improve-3 在 context 模块的投影：现状、改动说明、测试标准 |

## 不在本议题内

- 主代理与子代理的交互另议，包括通过会话工作区文件传递大段信息。本轮沿用子代理最终回复的现有结果通道。

- **Goal 模式本身的优化**：压缩后重新放回目标、完成前的独立核查，按这个顺序放在 [Goal 模式优化](../2026-12-03-goal-mode-optimization/README.md) 议题，不在本批次。
  - Goal 对输出截断的反应不需要专门处理：improve-2 在 agent loop 层统一续写，Goal 只看 run 成败（2026-12-04 用户确定，见 [improve-2 / 00 §1.1](improve-2/00-discussion.md)）。此前一度定为"例外"，已取消。
- **edit 前必须先读**：已另开议题，见 [edit-read-before-edit](../2026-12-03-edit-read-before-edit/README.md)。
- **会话内回忆工具、清理旧工具输出（微压缩）**：清理旧输出会影响缓存命中，两者以后放在一起考虑，暂不开议题。
- **撤销文件改动**：暂不做。
- **流式执行只读工具**（ZCode 在模型还没说完时就开始跑只读工具）：属于性能优化，不在本议题内。
- **把 loop 改写成事件溯源 actor 加插件体系**（dsh、kimi-code 的做法）：代价远大于收益，不做。

## 相关议题

| 议题 | 关系 |
|---|---|
| [轮次投影](../2026-11-06-turn-projection/README.md) | 定下了 run、turn、step、call 的术语表，improve-1 的命名纠正以它为准 |
| [System reminder](../2026-10-18-system-reminder/README.md) | 定下了六类提醒、todo 10/10 节奏、提醒不写进 tool_result 正文、当前不做通用 hooks。improve-1 的循环提醒要遵守这些决定；improve-3 的续接说明不走 reminder，写进摘要前言 |
| [压缩摘要质量](../2026-12-01-compact-summary-quality/README.md) | 当时把"原样保留用户原话"列为不做。improve-3 显式修订这一条，不占摘要正文、不改六节格式 |
| [模型等待与错误反馈](../2026-11-11-model-waiting-and-error-feedback/README.md) | D6 决定"部分输出后中断只保留内容并说明，本轮不做自动续写"。improve-2 重新打开这个决定，改为撞上输出上限时自动续写 |
| [执行可靠性 improve-3](../2026-09-19-execution-reliability/improve-3/04-test-and-acceptance.md) | T22 要求 length/filter 不能被续跑变成无限续写。improve-2 对三类截断做有界续写，合计连续 3 步截断即失败 |
| [loop-time](../loop-time/02-计划与实施方案.md) | 定下了 `maxSteps` 和最后一步关工具收尾的做法 |
