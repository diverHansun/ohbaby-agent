# LLM Client 现状与优化动机（improve-4）

> 关联全局议题：[工具输出与协议层加固](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/README.md)（对应 [improve-1 现状分析](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-1/01-problem-analysis-and-current-state.md)、[improve-2 现状分析](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-2/01-problem-analysis-and-current-state.md)）。基线：`main @ 370e5160`。

## 1. 受影响的权威设计文档

- [../goals-duty.md](../goals-duty.md)（`#L14-L15` 流结束工具参数解析与最终快照发布）
- [../architecture.md](../architecture.md)（`#L24-L30` 缓存控制、`#L34` 解析通过才发布正常最终快照）
- [../data-model.md](../data-model.md)（`#L11`、`#L23`、`#L71` `ParsedToolCall` 结构与 `ToolCallParseError`）
- [../dfd-interface.md](../dfd-interface.md)（`#L14`、`#L29` 工具解析失败异常契约）
- [../test.md](../test.md)（`#L14`、`#L17` 完成边界与缓存测试）

## 2. 当前问题摘要

1. **OpenAI 兼容流缺失/复用 `toolCall.index` 导致静默覆盖与 JSON 拼串**：`packages/ohbaby-llm/src/client/streaming.ts:603-629` 仅按 `toolCall.index` 索引槽位；代理省略 `index` 或复用 `index: 0` 发送第二条带不同 `id` 的调用时，会覆盖前一条 `callId`/`name` 并把两段 JSON 拼在一起。
2. **`parseToolCalls()` 遇畸形 JSON 直接终止流完成，且漏查非对象根类型**：`streaming.ts:189-203` 抛出 `ToolCallParseError` 丢弃同轮合法调用与 usage；`JSON.parse` 返回 `null`/`[]`/`"str"`/`123` 时强转为对象导致下游 `TypeError`。
3. **与 Anthropic 摘要 `messageBoundary` 的契约未明**：`prompt-cache.ts:239-259` 设定 `messageBoundary = messages.length - 2`，但边界后合并规则未与 Provider 侧形成明文约束。
