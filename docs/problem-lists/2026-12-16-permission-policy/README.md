# Permission 与工具审批策略 · 阶段 2A

同一用户会话里的主代理和子代理应当按同一套规则使用工具。第一项改动是修复用户已选择 Full access，后台子代理仍弹出审批框的问题。

| 轮次 | 日期 | 触发与范围 | 状态 |
| --- | --- | --- | --- |
| improve-1 | 2026-12-16 | 首轮：会话权限、Policy、人工审批、恢复确认与 Sandbox 交接 | 已合入 `main` |
| improve-2 | 2026-12-16 | 主动切割：Auto-review 审核请求、模型上下文、静默展示与四项 P1 修复 | 已完成试用并合入 `main@02388f93`，详见[验收记录](improve-2/05-implementation-acceptance.md) |
| improve-3 | 2026-12-17 | 复发返修与增强：方案 B′ 单层 Token 上下文、审核原文免脱敏与 L2/`curl -b` 定点修复、`medium` 推理降档与缓存断点修复 | 两阶段已实施，真实审核与显式缓存通过，审批展示旁路待处理，见[验收记录](improve-3/05-implementation-acceptance.md) |

第一轮确定哪些操作需要审核。第二轮落地 Auto-review 完整链路与四项 P1 修复。第三轮针对二轮中期验收暴露的脱敏误伤、跨轮裁剪与推理延迟/缓存失效问题做系统收口，不改前端 UI 和 SDK 协议。

## improve-1 · 权限归属和审批规则

| 文档 | 要回答的问题 |
| --- | --- |
| [00 讨论记录](improve-1/00-discussion.md) | 用户已经确认了哪些行为？ |
| [01 现状与问题](improve-1/01-problem-analysis-and-current-state.md) | 子代理为什么仍会弹窗？哪些地方在决定是否放行？ |
| [02 改造方案与范围](improve-1/02-optimization-plan-and-change-scope.md) | 怎样统一判断，按什么顺序改，哪些工作可以并行？ |
| [03 参考项目](improve-1/03-reference-projects.md) | 哪些实现值得借鉴，哪些取舍与 ohbaby 不同？ |
| [04 测试与验收](improve-1/04-test-and-acceptance.md) | 如何验证三档策略、现有两档的跨端行为及模拟审核结果？ |

## improve-2 · Auto-review

| 文档 | 要回答的问题 |
| --- | --- |
| [00 讨论记录](improve-2/00-discussion.md) | 哪些产品行为已确定？ |
| [01 现状与问题](improve-2/01-problem-analysis-and-current-state.md) | 现有审批、模型请求和客户端分别缺什么？ |
| [02 改造方案](improve-2/02-optimization-plan-and-change-scope.md) | 如何审核一次操作，哪些文件和函数负责接入？ |
| [03 参考项目](improve-2/03-reference-projects.md) | 独立请求和复用审核会话各有什么代价？ |
| [04 测试与验收](improve-2/04-test-and-acceptance.md) | 如何验证请求次数、执行结果、取消与重连？ |
| [05 验收记录](improve-2/05-implementation-acceptance.md) | 分支试用、静默改造与四项 P1 修复的实际结果是什么？ |

## improve-3 · Auto-review 上下文、脱敏边界与推理缓存优化

| 文档 | 要回答的问题 |
| --- | --- |
| [00 讨论记录](improve-3/00-discussion.md) | 本轮锁定了哪些架构、脱敏边界与推理预算决定？ |
| [01 现状与问题](improve-3/01-problem-analysis-and-current-state.md) | `main@02388f93` 在上下文预算、脱敏、推理档与缓存上存在哪些真实缺陷？ |
| [02 改造方案与范围](improve-3/02-optimization-plan-and-change-scope.md) | 方案 B′、审核原文免脱敏与 L2/`curl -b` 修复、单次解析 `medium` 推理降档、缓存断点与新提示词怎么分 2 阶段落地？ |
| [03 参考项目](improve-3/03-reference-projects.md) | Codex、Claude Code、DeepSeek Harness 等项目的哪些做法值得借鉴，哪些明确不抄？ |
| [04 测试与验收](improve-3/04-test-and-acceptance.md) | 如何用单测、集成测试、三协议序列化和真实 API 验收上下文、脱敏、缓存命中与三档延迟对比？ |
| [05 实施与验收](improve-3/05-implementation-acceptance.md) | 真实审核、显式缓存和三档对照结果如何？哪些发布条件仍未满足？ |

## 与 Sandbox 的交接

按[总规划](../../plans/2026-12-14-session-workspaces-and-remote-execution.md)，[Sandbox（2B）](../2026-12-16-sandbox-boundary/README.md)通过[已完成的 ToolExecutionEnvironment](../2026-12-15-execution-environment/improve-1/05-implementation-acceptance.md)核实目标和资源范围，Permission 决定如何审批。第三轮互审核对敏感资源的统一定义、Rewind 与 Undo 的确认范围，以及 Git 推送目标变化后的复核。

实施时以各轮 02 和 04 为准。每轮完成后再写 `05-implementation-acceptance.md` 记录实际验收结果。
