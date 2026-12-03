# 摘要请求预算的测试与验收

## 离线集成测试

在现有 [摘要请求测试](../../../../tests/integration/core/context/summary-request.integration.test.ts) 中构造可精确计数的窗口和历史。通过真实的压缩入口检查发给替身模型的请求，以及压缩结束后实际保存的摘要。

| 场景 | 验收标准 |
|---|---|
| 自动判断的边界 | 对同样的持续增长历史，改前改后在同一轮触发。覆盖阈值和输出预留两条触发条件，以及主动压缩的入口。 |
| 高思考档窗口分别只容纳约 32K、45K、超过 64K 的输出 | 扣掉实际输入和安全余量后，分别按可用空间申请 32K、45K 和 64K。对比基准请求，历史消息的选取保持一致。 |
| 端点输出限制更小或未知 | 实际上限服从端点限制。覆盖「端点上限 < 剩余空间 < 原发送基准」，确认完整输入仍能发出。能力未知时给现有额度。用户普通输出偏好为 8K 时，已确认支持的高思考路由仍可按摘要请求剩余空间提高额度。 |
| 关闭思考、固定预算、其他档位或思考模式 | 回归现有请求预算。固定预算分支仍能以已有方式申请 `16K + B`。 |
| 扩额后被服务端判定超窗 | 即使服务端只说明超窗，若发送基准能容纳原输入，断言两次请求的输入完全相同，第二次额度等于发送基准。若证据表明基准请求也超窗，按基准缺口和现有历史保护规则裁剪。覆盖临时错误之后再遇超窗，以及回退后仍失败，断言每次压缩最多发送两次实际摘要请求。 |
| 完成、截断、空正文、摘要过长 | 最终摘要和附加内容合计正好 16,384 token 可以保存。超过 1 token、模型截断或正文为空时，原历史继续有效。 |
| 连续两次压缩 | 普通请求使用实际保存的摘要和近期原文。第二次压缩将上一份摘要与可压缩的新增对话一起送给模型。成功后只使用最新一份摘要，近期原文按既有规则继续保留。 |

运行本轮涉及的集成测试。

```bash
pnpm exec vitest run tests/integration/core/context/summary-request.integration.test.ts tests/integration/core/context/compaction-plan.integration.test.ts tests/integration/adapters/ui-runtime/summary-completion.integration.test.ts
```

## 端点验证

首选官方 OpenAI Responses 路由。使用 `provider=openai`、`baseUrl=https://api.openai.com/v1`、`interfaceProvider=openai-responses` 和 `model=gpt-6.1-sol`，实际向 `POST https://api.openai.com/v1/responses` 请求，固定 `reasoning.effort=high`。官方模型页列出 128,000 token 的最大输出，并确认支持 `high`。Responses 的 `max_output_tokens` 由思考和可见输出共享。项目已有同一路由在 `medium` 档的真实工具闭环记录。本轮 `high` 档的压缩还未发请求验证。 [模型规格](https://developers.openai.com/api/docs/models/gpt-6.1-sol) · [Responses 请求参考](https://developers.openai.com/api/reference/resources/responses/methods/create) · [项目测试记录](../../../../tests/models-4-tests.md#2026-11-08-请求测试与页面端到端测试)

1. 准备同一份长历史的两个独立会话副本，固定模型、`high` 档、工具和摘要提示词。选用脱敏测试数据，确保扣除完整摘要输入和安全余量后，窗口剩余空间大于发送基准。
2. 通过 `/compact` 分别执行基准构建和扩额构建。在发送边界核对实际 `max_output_tokens`，并核对两次请求的输入相同。记录结束原因、总输出 token、能取得时的思考 token 和最终保存的摘要大小。
3. 压缩后继续一轮，检查重要路径、错误和未完成事项能否从下一轮上下文恢复。记录所用路由和结果。如果首选路由无法使用，可改用另一条已核实支持 `high` 档、共享输出预算且单次输出超过 32K 的直连路由。找不到可验证路由时，标明真实端点验收仍待补做。离线替身只验证程序计算和发送参数的行为。

实施验收时把离线结果、真实端点和观测到的截断情况记入 `05-implementation-acceptance.md`。如果两次请求都正常完成，记录为兼容性验证，32K 截断的改善还需要能复现的样本。
