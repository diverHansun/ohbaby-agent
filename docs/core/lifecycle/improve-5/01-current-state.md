# Lifecycle 现状与优化动机（improve-5）

> 关联全局议题：[工具输出与协议层加固](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/README.md)（对应 [improve-1 现状分析](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-1/01-problem-analysis-and-current-state.md)、[improve-2 现状分析](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-2/01-problem-analysis-and-current-state.md)）。基线：`main @ 370e5160`。

## 1. 受影响的权威设计文档

- [../architecture.md](../architecture.md)（`#L35` `commitModelStep`、`#L38` 协议解析与工具失败边界）
- [../data-model.md](../data-model.md)（`#L27` `tool_parse_failure` 终态）
- [../dfd-interface.md](../dfd-interface.md)（`#L10,L15,L37` `callId` 唯一性与工具调用持久化）

## 2. 当前问题摘要

1. **`createDefaultToolCallId()` 跨轮重名且同轮重复 `callId` 直接崩溃**：`packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts:222-230,574-575` 在单次 `runTurn()` 内部用 `let nextId = 1` 计数，跨轮产出重复 `tool_call_1`；`commitModelStep`（`L1173`）早于 `normalizeToolCalls`（`L1275`）执行，带 `modelState` 省略 ID 时撞 `store.ts:598`；同轮收到重复非空 `callId`（如兼容代理发双 `call_0`）时，`L2011` `toolParts.size !== toolCalls.length` 当场抛 `ToolDeliveryError` 并留下孤儿 `pending`。
2. **工具参数畸形与空工具名直接终结整次运行**：`lifecycle.ts:147-152,1808-1829` 捕获 `ToolCallParseError` 直接以 `tool_parse_failure` 终止；`store.ts:599` 遇 `tool.name.trim() === ""` 抛错，被 `lifecycle.ts:1190-1216` 变为 `model_state_persistence_failure`。
3. **`commitModelStep` 依赖 `ToolPart` 与 `native.items` 严格等价**：`store.ts:596-605,628-639` 强校验 `JSON.parse(tool.argumentsJson)` 与 `tool.arguments` 及 `modelState.output` 一致，需要明确畸形调用落盘占位契约。
