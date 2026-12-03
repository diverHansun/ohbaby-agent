# LLM Client 改动说明（improve-4）

> 本文是全局方案在 `packages/ohbaby-llm/src/client/` 的模块投影，详见 [improve-1 02 方案](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-1/02-optimization-plan-and-change-scope.md) 与 [improve-2 02 方案](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-2/02-optimization-plan-and-change-scope.md)。

## 1. 目标改动

1. **修复 OpenAI 兼容流缺失/复用 `toolCall.index` 槽位覆盖**（`providers/types.ts:65-70`、`openai-compatible.ts:202`、`streaming.ts:601-630` — 对应 `improve-1`）：
   - 允许上游省略编号，按能唯一区分调用的编号或 ID 拼接参数。首片可以稍后补 ID。只带工具名的首片可建立首个调用，无标识纯参数片段仅在有唯一候选时续接。归属有歧义时按协议异常结束本步，所有工具零执行。
2. **扩展 `ParsedToolCall` 契约**（`types.ts` — 对应 `improve-2`）：
   - 新增可选只读字段 `readonly parseError?: string` 与 `readonly rawArgumentsExcerpt?: string`（经包内 `sanitize-unicode.ts` 的 `sliceHeadSafe` 截断至 ≤ 1,024 字符）；保留 `ToolCallParseError` 导出兼容。
3. **改造 `parseToolCalls()` 为单调用级软错误并统一对齐 `nativeOutput.items`**（`streaming.ts` — 对应 `improve-2`）：
   - 剥离可选前导 UTF-8 BOM `\uFEFF`；空串或纯空白映射为 `{}`；`JSON.parse` 失败或非 plain object 产出 `parseError` + `rawArgumentsExcerpt`，严禁 `repairJson`。Responses 原生调用副本同步使用去掉前导 BOM 的合法参数文本。
   - 作为唯一归口，在 `ModelStateSchema.parse` 与 `validateNativeProjection` 之前，对所有被规整为空对象（含空串、纯空白、畸形、非对象）的调用克隆并同步规整 Responses `nativeOutput.items` 的 `function_call.arguments = "{}"`。
   - 保持 `finishReason === "length"` / `"content_filter"` 跳过 `parseToolCalls`。
4. **对齐 `prompt-cache.ts` 摘要边界契约**（对应 `improve-1`）：
   - 保持 `messageBoundary = messages.length - 2` 计算，配合 `anthropic.ts` 合并尾条 `user` 而不丢失断点。

## 2. 改完后需同步的权威文档

- [../architecture.md](../architecture.md)（`#L34`）：修订为「单条工具参数畸形时作为结构化 `parseError` 随正常完成快照交付上层自纠」。
- [../data-model.md](../data-model.md)（`#L11,L23,L71`）与 [../dfd-interface.md](../dfd-interface.md)（`#L14,L29`）：更新 `ParsedToolCall` 字段及错误流向。
- [../test.md](../test.md)（`#L14`）：更新 `completion.unit.test.ts` 中工具 JSON 解析失败的预期并纳入 `toolCall.index` 容错测试。
