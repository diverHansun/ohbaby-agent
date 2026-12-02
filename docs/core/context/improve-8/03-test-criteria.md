# Context 测试与验收标准（improve-8）

> 对应全局验收文档：[improve-1 04 验收](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-1/04-test-and-acceptance.md)（T1、T3、T11）、[improve-2 04 验收](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-2/04-test-and-acceptance.md)（T12）、[improve-3 04 验收](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-3/04-test-and-acceptance.md)（T1、T4）。

## 1. 关键验证场景

- **`isError` 投影精确性**：`error`/`aborted`/中断兜底产出 `isError: true`；`completed`（含 `bash` exit code 1）不带 `isError` 键。
- **普通回放与摘要**。沿用已有投影和序列化用例，取同一份工具记录验证两条路径。正文已有的事实只出现一次，文件工具有实际数值时保留原精度 `mtimeMs`，`task(list)` 有下一页时能取到真实 `nextCursor`；后台任务 ID 和异常退出状态可见。选一条旧记录验证回放补全后数据库内容不变。
- **MCP 结果**。在现有用例里覆盖新 MCP 正文与结构化字段等价、新 MCP 独有值在正文中、旧记录只有结构化字段、假值与大值。验证每个独有值只出现一次，最终结果含标签、预览和文件提示仍不超过 65,536 UTF-8 字节。正文为空但投影有值时，下一轮模型请求不出现空结果占位。
- **取消历史**。沿用 `failed-history.unit.test.ts` 核对未完成步骤只回放中断说明，以及已提交工具轮在全部配对结果后追加说明。含原生思考块的无工具历史由 Anthropic 的 T11 核对块内容、顺序和消息边界。
- **摘要缓存契约**：`prompt-cache-wire.contract.test.ts` 全量通过。

## 2. 验收命令

- `pnpm vitest run packages/ohbaby-agent/src/core/context`
