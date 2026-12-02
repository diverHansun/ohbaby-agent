# Tool Scheduler 现状与优化动机（improve-3）

> 关联全局议题：[工具输出与协议层加固](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/README.md)（对应 [improve-2 现状分析](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-2/01-problem-analysis-and-current-state.md)、[improve-3 现状分析](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-3/01-problem-analysis-and-current-state.md)）。基线：`main @ 370e5160`。

## 1. 受影响的权威设计文档

- [../goals-duty.md](../goals-duty.md)（`#L163-L165` `N1`：仅说明不负责工具具体实现，未定义容量兜底职责）
- [../architecture.md](../architecture.md)（`#L189-L199,L319-L329` 执行前校验流程）
- [../data-model.md](../data-model.md)（`#L108-L115` `ToolCallRequest`、`#L207,L423-L430` `ValidationError`）
- [../dfd-interface.md](../dfd-interface.md)（`#L50-L91` 执行前校验、`#L452-L462` 责任边界表；以及 [docs/tools/dfd-interface.md#L484](../../../tools/dfd-interface.md) 显式将输出截断排斥在 `ToolScheduler` 之外）

## 2. 当前问题摘要

1. **缺少上游 JSON 解析失败的短路入口**：`packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts:2049-2106`（`prepareCall`）只接收 `params: Record<string, unknown>` 并运行 `validateParameters`。一旦上游把畸形 JSON 降级成 `{}`，无必填参数的工具（如 `list`、`todo_read`、`glob`）会直接通过校验并被误执行。
2. **`runTool` 出口完全无容量兜底**：`scheduler.ts:1788-1823` 在 `success` 与 `catch (error)` 两条分支原样透传任意大小的输出和错误文本，导致 `mcp_*`、`McpToolExecutionError`、`mcp_resource`、`mcp_prompt`、`skill_resource`、`skill`、`agent(list/stop/close)` 等全部无上限裸奔。
