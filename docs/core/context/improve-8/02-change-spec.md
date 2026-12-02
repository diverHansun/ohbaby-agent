# Context 改动说明（improve-8）

> 本文是全局方案在 `packages/ohbaby-agent/src/core/context/` 的模块投影，详见 [improve-1 02 方案](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-1/02-optimization-plan-and-change-scope.md)、[improve-3 02 方案](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-3/02-optimization-plan-and-change-scope.md)。

## 1. 目标改动（按议题轮次对应）

1. **`serializer.ts` 按需透传 `isError: true`**（对应 `improve-1`）：
   - 当 `part.state.status !== "completed"`（即 `"error"`、`"aborted"` 及未完成中断兜底 `"pending"`/`"running"`）时在 `role: "tool"` 消息上写入 `isError: true`；`"completed"`（含 `bash` 非 0 正常退出）省略该键。
   - 保持 `serializer.ts:175` 直接 `JSON.stringify(part.state.input)` 回放，不改动 `ToolState` 结构（KISS）。
   - 回放取消历史时沿用本步已有的中断事实，步骤未完成就取消时只发中断说明。工具轮已提交后取消时，各工具结果仍按调用 ID 配对，排在该轮取消说明之前。
2. **MCP 独有结果与最终预算**（对应 `improve-3`）。新的 MCP 成功或错误结果在正文中保留一份独有的 `structuredContent`，包括 `0`、`false`、`""`、`null`。正文已给出等价值时直接复用；新记录不会把大对象再写入 metadata。读取旧记录时，共享投影从 `metadata.structuredContent` 补回正文缺少的独有值。
   - 每条模型工具结果的完整文本最多 64 KiB（UTF-8），包括正文、标签、序列化字段、预览标记及路径提示。大值使用有界预览；成功保存全文时提供真实文件路径。普通回放和摘要共享该边界，旧记录重开后同样受限。优先保留后续操作所需字段和完整标签，先缩短过大的结构化值，再裁正文。
   - 新结果在 MCP 入口将图片和音频块替换为简短的文字提示，回放与摘要沿用提示，纯图音结果也有可读正文。历史正文继续接受相同的总字节上限，不另作媒体迁移。

## 2. 改完后需同步的权威文档

- [../data-model.md](../data-model.md)、[../dfd-interface.md](../dfd-interface.md) 与 [../goals-duty.md](../goals-duty.md)：补充 `ModelMessage.isError` 投影规则，说明普通回放与摘要共同使用的工具结果投影及预算。
- [../improve-2/tool-metadata-whitelist.md](../improve-2/tool-metadata-whitelist.md)：补充旧 MCP 结构化结果的只读回放方式，以及所有工具结果的最终字节预算。
- [../test.md](../test.md)：同步 `summary-serialization` 对 MCP 结构化值的去重、完整工具结果的容量边界与 `isError` 验收。
