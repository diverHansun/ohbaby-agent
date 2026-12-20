# Context improve-11 · 当前占用的计算与展示

2026-12-20，基线 `a570b4e3`。对应 [Context Usage 全局问题分析](../../../problem-lists/2026-12-20-context-usage/improve-1/01-problem-analysis-and-current-state.md)。

## 当前模块边界

Context 组装消息、系统提示和工具，计算占用与压缩预算，决定是否压缩并验证候选。Lifecycle 持有最终发送的 `PreparedStep`，也接收提供方用量。UI 适配层维护可供客户端读取的快照。完整请求和内部模型状态留在服务端。

| 现有文档 | 现状及本轮影响 |
| --- | --- |
| [目标与职责](../goals-duty.md) | Context 继续负责准备和测量请求。需要明确同一输入的展示与压缩共用总量 |
| [架构](../architecture.md) | 校准影响普通请求和压缩试算。`context-manager.ts` 保存会话、作用域和模型级状态，`forModel` 区分实际执行与临时查看。更新方式需要调整 |
| [数据模型](../data-model.md) | `PreparedStep.sentHeuristic` 对应本次请求的原始估值。`ContextOccupancyComposition` 只有七项，`conversation` 无法区分消息、工具和提醒 |
| [数据流与接口](../dfd-interface.md) | `updateCalibrationFactor` 收到真实用量后更新系数，尚缺少对已失效请求的身份检查，以及运行结束后的新快照 |
| [前次分项设计](../improve-6/02-optimization-plan-and-change-scope.md) | 分项原始估值可以与总量不同。本轮拟让展示值严格相加，保留旧客户端可读的七项 |
| [测试](../test.md) | 既有压缩事务、预算、模型隔离仍有效。校准和分项断言须随新契约调整 |

## 三处需要一起处理的地方

1. `measureUsage` 在每种请求上乘同一个系数。移除原有平滑系数时，空历史和候选摘要不能照搬普通请求公式。
2. `estimateContextOccupancyComposition` 会再次序列化历史，逐项估值。`protectedInputs` 投影为尾部消息后可能失去来源。若只按 `role` 分类，后台结果、提醒和用户消息仍会混在一起。
3. `contextUsageToContextWindowUsage` 保留窗口比率，预算字段没有传出去。实测反馈不触发已提交历史的重读，UI 可能长期停在发送前。

[下一篇说明模块改动](02-change-spec.md)，[测试要求](03-test-criteria.md) 单独列出。
