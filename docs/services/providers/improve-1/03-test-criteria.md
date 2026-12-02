# Providers 测试与验收标准（improve-1）

> 对应全局验收文档：[improve-1 04 验收](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-1/04-test-and-acceptance.md)（T1–T6、T8–T12）、[improve-2 04 验收](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-2/04-test-and-acceptance.md)（T4、T6）、[improve-3 04 验收](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-3/04-test-and-acceptance.md)（T9）。

## 1. 测试策略

纯 `ohbaby-llm` 协议与工具函数单测放 `packages/ohbaby-llm/src/providers/`，保持 `ohbaby-llm` 零 workspace 反向依赖。

## 2. 关键验证场景

- **Anthropic `is_error`、空工具结果兜底 & Responses 白名单**：`isError: true` 时 Anthropic 发出 `is_error: true`；`openai-responses.ts` 放行 `boolean | undefined`；三 Provider 收到空/空白工具结果（含 Anthropic 空数组）统一发出 `"(no tool output)"`，绝不发出 `""` 或 `"[]"`。
- **Anthropic 摘要与取消回放**。验证 `messageBoundary` 的三个历史末尾（`user`、`tool`、`assistant`），含空串时也能正确保留缓存断点，避免相邻双 `user` 和空文本块。复用 T11 分别验证已提交与未完成步骤、工具配对、signed / redacted 块和独立消息边界。
- **回放防御与流式容错**：`improve-1` 下 `parseToolInputForReplay` 降级 `{}` 且不改流式；`improve-2` 下 Anthropic/Responses 容忍空/非法字符串工具名与坏 JSON 不断流，Turn N+1 出站经 `sanitizeReplayToolName` 清洗后满足 `^[a-zA-Z0-9_-]{1,64}$`（正常已声明名原样不变）。
- **回放 ID 与配对**：合法且不冲突的 ID 原样保留；非法、超长、复合或重名 ID 必须改写时使用稳定短后缀。覆盖旧库同轮重名按顺序配对，以及追加普通调用和追加原生 ID 真碰撞两种情况。真碰撞允许受影响的历史前缀改变，调用和结果须一一对应，同源原生 ID 保留。Responses 原始空 ID 仍拒收。
- **出站清洗与 Schema。** 三种协议清理孤立代理字符，合法结构沿用原对象。复用 MCP 发现用例，用 SDK 验证裸 `{}` 被拒、`{type:"object"}` 和带 `oneOf` 的对象通过。另在直调 `ohbaby-llm` 的既有请求用例中确认裸 `{}` 得到对象根；“路径和 ID 二选一”的约束及 `uniqueItems` 等字段随实际请求保留。真实模型 E2E 再核对请求和端点响应。

## 3. 验收命令

- `pnpm vitest run packages/ohbaby-llm/src/providers`
- `pnpm vitest run packages/ohbaby-agent/src/core/context/prompt-cache-wire.contract.test.ts`
