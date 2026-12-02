# Context 现状与优化动机（improve-8）

> 关联全局议题：[工具输出与协议层加固](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/README.md)（对应 [improve-1](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-1/01-problem-analysis-and-current-state.md)、[improve-2](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-2/01-problem-analysis-and-current-state.md)、[improve-3](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-3/01-problem-analysis-and-current-state.md)）。基线：`main @ 370e5160`。

## 1. 受影响的权威设计文档

- [../goals-duty.md](../goals-duty.md)（`#L47-L50,L168` 工具配对与元数据投影）
- [../data-model.md](../data-model.md)（`#L211-L220` 工具消息与元数据投影）
- [../dfd-interface.md](../dfd-interface.md)（`#L277` 工具元数据投影接口）
- [../improve-2/tool-metadata-whitelist.md](../improve-2/tool-metadata-whitelist.md)（原 `<tool_metadata>` 投影白名单设计）
- [../test.md](../test.md)（`#L170` 元数据投影测试）

## 2. 当前问题摘要

1. **`serializer.ts` 未透传 `isError`**：`packages/ohbaby-agent/src/core/context/serializer.ts:194-198` 对 `error`/`aborted`/未完成中断 `ToolPart` 均未输出 `isError: true`，导致 Anthropic 适配器无法设置原生 `is_error`。
2. **共享投影同时包含重复字段和下一轮必需的事实。** `serializer.ts` 用它回放工具结果，`serialization.ts` 用它整理摘要。目前 `bash` 和 `task` 会投影内部执行时间，`agent` 的部分操作会重复输出正文里的 JSON。旧 `read` 结果的 `mtimeMs`、后台任务 ID 和部分 MCP 的 `structuredContent` 却只存在 `ToolPart.state.metadata`。收窄投影时需要区分这两类数据。
3. **已提交步骤和取消半步的回放不同**。`serializer.ts:57-59` 对 `finish: "error"` 只取中断说明。`serializer.ts:80-92` 对已提交步骤先投影原生正文和工具结果，再追加本步取消说明；无工具时正文和说明才会相邻。
