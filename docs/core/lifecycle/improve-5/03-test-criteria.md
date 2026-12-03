# Lifecycle 测试与验收标准（improve-5）

> 对应全局验收文档：[improve-1 04 验收](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-1/04-test-and-acceptance.md)（T7、T12）、[improve-2 04 验收](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-2/04-test-and-acceptance.md)（T5、T6、T7）。

## 1. 关键验证场景

- **跨轮省略 `callId` 与同轮重复 `callId`**：同一会话连续两轮（含带 `modelState`）省略 `toolCall.id` 时生成唯一 ID 且 `commitModelStep` 不报错；同轮收到两条 `id: "call_0"` 时去重为 `call_0` 与 `call_0__2`，不触发 `ToolDeliveryError` 也不留孤儿 `pending`。
- **畸形参数与空/非法工具名自纠闭环**：正常流结束含畸形 JSON 或 `name: ""`/`"   "`/`"functions.read"` 时，`commitModelStep` 事务成功、调度器返回软错误、下一轮模型拿到带 `isError: true` 的错误结果并修正重试成功。对空串和纯空白名，核对生命周期事件与持久化记录的原名、调用 ID 和错误归属，展示及 SDK 进度沿用 T6。
- **空调用兜底**：`finishReason === "tool_calls"` 但 0 条调用仍安全终止于 `tool_parse_failure`。

## 2. 验收命令

- `pnpm vitest run packages/ohbaby-agent/src/core/lifecycle packages/ohbaby-agent/src/core/message`
