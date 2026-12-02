# 摘要请求预算的现状与问题

2026-12-02 代码基线为 `main@370e5160`。本轮的目标规则见 [00](00-discussion.md)。

## 1.1 现在怎么计算

`summaryRequest` 用同一套预算构造了两种请求。一种用于估算是否该自动压缩，另一种实际发给模型。关闭思考时用正文额度，有固定思考预算时加上 `B`，开启思考但无固定预算时再加 16,384 token。本地保存前会从正文额度里扣除自动附加的文件清单等内容，再校验最终摘要大小。 [预算构造](../../../../packages/ohbaby-agent/src/core/context/context-manager.ts#L671) · [实际请求准备与校验](../../../../packages/ohbaby-agent/src/core/context/context-manager.ts#L897)

自动判断会为普通回复和下一次摘要分别留空间。若把共用的 32K 直接换成 64K，普通对话会更早触发压缩。真正发摘要前还有一道容量校验。超窗时，现有流程可以从摘要请求副本里移除较老的完整消息组。更大的输出预留也可能因此减少模型能读到的历史。 [自动触发](../../../../packages/ohbaby-agent/src/core/context/context-manager.ts#L1296) · [摘要输入容量检查](../../../../packages/ohbaby-agent/src/core/context/context-manager.ts#L917)

## 1.2 为什么要分开两个数

对思考和正文共享总输出额度的端点，高思考档可能用去大部分额度。Pi 已经记录过此类截断，但 OhBaby 现有的两条真实压缩记录只有 835 和 1,398 token 的输出，思考用量均为 0。这两条记录可以作为正文用量的参考，高思考档会用多少还缺少同类样本。 [实测输出](../overview-direction-and-decisions.md) · [思考用量记录](../reference-projects.md#4-草稿区analysis) · [Pi 的故障与调整](03-reference-projects.md)

摘要成功后，后续普通请求放入实际保存的摘要和保留的近期原文。压缩时消耗的思考 token 不会写进摘要正文。下一次压缩会把活动的旧摘要一起纳入输入，成功后更新为一份摘要。 [正文提取](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/prompt-context.ts#L132) · [选中旧摘要](../../../../packages/ohbaby-agent/src/core/context/context-manager.ts#L748) · [压缩后的上下文](../../../../packages/ohbaby-agent/src/core/context/context-manager.ts#L1157)

## 1.3 窗口大小和输出上限的来源

| 数据 | 当前含义 | 实现影响 |
|---|---|---|
| 模型上下文窗口 | 连接配置和探测用于确定模型能容纳多少输入和输出 | 可沿用现有窗口和安全余量，测量实际摘要请求。 [窗口探测](../../../../packages/ohbaby-agent/src/config/llm/context-window-probe.ts) |
| 普通回复的 `maxOutputTokens` | 普通请求的输出偏好 | 单次输出硬上限需要从对应模型和端点另行确认。 [配置含义](../../../../packages/ohbaby-llm/src/config/model-profile.ts#L26) |
| 思考档位探测 | 检查端点是否接受档位参数，探测请求最多输出 32 token | 可确认档位可用。硬上限与实际思考用量仍需其他证据。 [请求探测](../../../../packages/ohbaby-agent/src/config/llm/reasoning-active-probe.ts#L82) |

现有 [Context 架构文档](../../../core/context/architecture.md) 已说明自动触发前的预留和实际摘要请求的容量检查。实施时补上实际请求的扩额规则，沿用原触发公式、尾段选择和提交规则。

现有 [摘要请求集成测试](../../../../tests/integration/core/context/summary-request.integration.test.ts) 覆盖了静态预算、触发和超窗裁剪。新增验证重点是提高实际输出额度时，观察触发点、实际发出的历史和存入的摘要是否符合原规则。做法见 [02](02-optimization-plan-and-change-scope.md) 和 [04](04-test-and-acceptance.md)。
