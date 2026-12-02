# Providers 现状与优化动机（improve-1）

> 关联全局议题：[工具输出与协议层加固](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/README.md)（对应 [improve-1 现状分析](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-1/01-problem-analysis-and-current-state.md)、[improve-2 现状分析](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-2/01-problem-analysis-and-current-state.md)、[improve-3 现状分析](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-3/01-problem-analysis-and-current-state.md)）。基线：`main @ 370e5160`。

## 1. 受影响的权威设计文档

- [../data-model.md](../data-model.md)（`#L13` `tool` 消息模型、`#L15` `ModelToolCall`、`#L37` 缓存控制）
- [../architecture.md](../architecture.md)（`#L37-L39` 协议投影、严格校验与异常边界）
- [../test.md](../test.md)（`#L11` 请求投影与校验测试范围）

## 2. 当前问题摘要

1. **缺少原生工具错误语义、空工具结果未兜底且白名单拦截新字段**：`types.ts:157-161` 的 `role: "tool"` 无 `isError`，`anthropic.ts:274-281` 不发 `is_error: true`；`openai-responses.ts:131` 的 `allowedKeys` 仅放行 `["role", "content", "callId"]`；三 Provider 均原样发送空工具结果 `""`（且 `anthropic.ts:118` 空数组分支会退化输出字面量 `"[]"`）。
2. **Anthropic 摘要与取消历史**。`anthropic.ts:426-431` 直接拼接摘要前后的 `user`。历史中已提交的无工具步骤若有紧邻的取消说明，`serializer.ts:80-92` 会投影出相邻的 `assistant`。未完成就取消的步骤只投影中断说明。
3. **Anthropic `parseToolInput` 缺回放兜底，且空/非法工具名与畸形流式参数易断流或毒死下一轮**：`anthropic.ts:133-147` 历史回放遇坏 JSON 抛错；`anthropic.ts:530-538,636-654` 与 `openai-responses-stream.ts:126-130` 对空工具名和坏 JSON 提前硬抛；下一轮回放时三 Provider 对空名、空白名、非法字符与 > 64 字符工具名均无出站清洗。
4. **跨厂商 `tool_call_id` 原样透传**：Kimi（`functions.read:0`）切 Anthropic 违反 `^[A-Za-z0-9_-]{1,64}$`，Responses（64 字符）切 OpenAI Chat 超 40 字符上限，且历史重复 ID 会撞车。
5. 出站尚缺孤立 UTF-16 代理字符清洗。真实 MCP 工具发现经 SDK 的 `listTools()` 校验：裸 `{}` 会在发现阶段被拒绝，`{type:"object"}` 可通过，带 `type:"object"` 的 `oneOf` 也可通过。直调 `ohbaby-llm` 是另一条入口。目前直调传 `{}` 时，Anthropic 本地报错；Chat 原样转发，Responses 原样转发并设置 `strict: false`。
