# Permission 与工具审批策略 · 阶段 2A

同一用户会话里的主代理和子代理应当按同一套规则使用工具。第一项改动是修复用户已选择 Full access，后台子代理仍弹出审批框的问题。

| 轮次 | 日期 | 范围 | 状态 |
| --- | --- | --- | --- |
| improve-1 | 2026-12-16 | 会话权限、Policy、人工审批、恢复确认与 Sandbox 交接 | [第三轮互审完成](improve-1/00-discussion.md#2026-12-16--第三轮互审结论)，尚未实施 |
| improve-2 | 2026-12-16 | Auto-review 审核请求、模型上下文与工具行提示 | 已完成对抗性审查，尚未实施 |

第一轮确定哪些操作需要审核。完成与 Sandbox 的第三轮互审后，第二轮单独讨论 [Auto-review](improve-2/00-discussion.md)。第一轮的模拟验收保持独立，不依赖真实审核服务。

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

## 与 Sandbox 的交接

按[总规划](../../plans/2026-12-14-session-workspaces-and-remote-execution.md)，[Sandbox（2B）](../2026-12-16-sandbox-boundary/README.md)通过[已完成的 ToolExecutionEnvironment](../2026-12-15-execution-environment/improve-1/05-implementation-acceptance.md)核实目标和资源范围，Permission 决定如何审批。第三轮互审核对敏感资源的统一定义、Rewind 与 Undo 的确认范围，以及 Git 推送目标变化后的复核。

实施时以各轮 02 和 04 为准。每轮完成后再写 `05-implementation-acceptance.md` 记录实际验收结果。
