# Lifecycle 改动说明（improve-5）

> 本文是全局方案在 `packages/ohbaby-agent/src/core/lifecycle/`（及关联 `core/message/store.ts`）的模块投影，详见 [improve-1 02 方案](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-1/02-optimization-plan-and-change-scope.md) 与 [improve-2 02 方案](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-2/02-optimization-plan-and-change-scope.md)。

## 1. 目标改动

1. **默认 `callId` 唯一化与同轮重复 `callId` 去重前置**（`lifecycle.ts` — 对应 `improve-1`）：
   - `createDefaultToolCallId()` 改用 `randomUUID()` 生成（如 `tool_call_<16-hex>`），消除跨轮重名。
   - 将 `normalizeToolCalls()` 提前到 `commitModelStep`（`L1171`）之前**单次执行**（`L1275` 直接复用，不重复归一化），同时完成省略 `callId` 补齐与**同轮内重复 `callId` 去重**（使用 `seen: Set<string>` 循环避让如 `"call_0__2"` 碰撞，针对不携带 native `toolCalls` 的 OpenAI Compatible 等调用），避免撞 `store.ts:598` 与 `lifecycle.ts:2011` `ToolDeliveryError`。
2. **透传 `parseError` / `rawArgumentsExcerpt`、放宽空工具名持久化并收窄 `tool_parse_failure`**（`lifecycle.ts`、`core/message/store.ts` — 对应 `improve-2`）：
   - 移除 `store.ts:599` `prepareModelStep` 中 `tool.name.trim() === ""` 的硬抛（保留 `callId` 非空与 JSON 等价校验），避免空/空白工具名触发 `model_state_persistence_failure`。
   - 将 `ParsedToolCall.parseError` 与 `rawArgumentsExcerpt` 原样透传进 `ToolCallRequest`（不覆盖 `ResolvedToolCall.rawArguments` 与 `ToolPart.state.raw`）交给 `ToolScheduler` 在 `prepareCall` 短路返回 `ValidationError`，空/非法工具名走既有软错误，经 `CallDelivery` 正常落盘 `ToolPart (status: "error", input: {})` 并进入下一轮让模型自纠（同时核对空名下的 `beforeToolCall` 钩子与 SDK 可见性边界）。
   - `commitModelStep` / `appendToolParts` 对畸形项按 `arguments: {}`、`argumentsJson: "{}"` 落盘，与 `modelState.output` 中的安全占位保持 100% 一致。
   - `terminalReason: "tool_parse_failure"` 仅保留用于 `shouldExecuteTools && parsedToolCalls.length === 0` 等协议空壳场景。

## 2. 改完后需同步的权威文档

- [../architecture.md](../architecture.md)（`#L38`）与 [../data-model.md](../data-model.md)（`#L27`）：写明单条畸形参数与空/非法工具名走软容错，`tool_parse_failure` 仅兜底零调用空壳异常。
- [../dfd-interface.md](../dfd-interface.md)（`#L10,L37`）：补充默认 `callId` 唯一性与同轮重复去重保证。
