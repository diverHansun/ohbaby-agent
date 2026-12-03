# Context 测试与验收标准（improve-8）

> 对应全局验收文档：[improve-1 04 验收](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-1/04-test-and-acceptance.md)（T1、T3、T11）、[improve-3 04 验收](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-3/04-test-and-acceptance.md)（T1、T4–T6）。

## 1. 关键验证场景

- **`isError` 投影精确性**：`error`/`aborted`/中断兜底产出 `isError: true`；`completed`（含 `bash` exit code 1）不带 `isError` 键。
- **历史结果的总字节数**。复用已有序列化用例：给普通回放和摘要同一条超限的旧工具结果，按现有字段规则投影，再以实际发送的完整文本计量，包含标签、JSON 转义、预览标记和路径时也须 ≤ 65,536 UTF-8 字节。回放后原始数据库记录保持原样。
- **MCP 结果**。在现有用例里覆盖新 MCP 正文与结构化字段等价、新 MCP 独有值在正文中、旧记录只有结构化字段、假值与大值。验证每个独有值只出现一次，最终结果含标签、预览和文件提示仍不超过 65,536 UTF-8 字节。正文为空但投影有值时，下一轮模型请求不出现空结果占位。
- **取消历史**。沿用 `failed-history.unit.test.ts` 核对未完成步骤只回放中断说明，以及已提交工具轮在全部配对结果后追加说明。
- **摘要缓存契约**：`prompt-cache-wire.contract.test.ts` 全量通过。

## 2. 验收命令

- `pnpm vitest run packages/ohbaby-agent/src/core/context`
