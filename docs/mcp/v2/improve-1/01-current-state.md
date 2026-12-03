# MCP v2 现状与优化动机（improve-1）

> 关联全局议题：[工具输出与协议层加固](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/README.md)（对应 [improve-3 现状分析](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-3/01-problem-analysis-and-current-state.md)）。基线：`main @ 370e5160`。

## 1. 受影响的权威设计文档

- [../goals-duty.md](../goals-duty.md)（`#L44,L48` 结果投影与 Schema 准入）
- [../architecture.md](../architecture.md)（`#L101,L107,L110` 并发连接、catalog 注入与已加载工具排序）
- [../data-model.md](../data-model.md)（`#L142-L151,L209-L214` `structuredContent` 与准入 Schema）
- [../dfd-interface.md](../dfd-interface.md)（`#L20,L68-L72,L81,L87,L111` `getAllTools`、catalog、`原始 inputSchema`、`transformMcpResult`）
- [../test.md](../test.md)（`#L26` `structuredContent` 校验；以及旧 v1 `docs/mcp/data-model.md#L290-L315` 的内联 base64 假设）

## 2. 当前问题摘要

1. **媒体块把原始 base64 拼进纯文本且漏处理资源**：`tool-adapter.ts:65-77` 将 `image`/`audio` 拼成无上限 base64 文本、静默丢弃 `resource.blob` 与 `resource_link` 的 `name`/`description`/`mimeType`；`resource-prompt-tools.ts:97-135` 的 `mcp_prompt` 用 `JSON.stringify(result.messages, null, 2)` 裸倒 base64。
2. **`structuredContent` 与 `McpToolExecutionError` 绕过大小上限**：`tool-adapter.ts:98-100,145-152` 把无上限 `structuredContent` 放进 SQLite `metadata` 并经 `<tool_metadata>` 透传，把无上限 `output` 塞进错误消息。
3. 旧 MCP 本地名可长达 256 字符，超过部分端点的名称限制。真实 MCP 工具发现经 SDK 的 `listTools()` 校验：裸 `{}` 会在发现阶段被拒绝，`{type:"object"}` 可通过，带 `type:"object"` 的 `oneOf` 也可通过。直调 `ohbaby-llm` 是另一条入口。
4. **工具列表与 Schema 存在 4 处非确定性**：`McpManager.initialize()` 并发连接按完成顺序写 `this.clients` 使 `getAllTools()` 乱序；并行 `select_tools` 存在竞态与重启错位；`inputSchema` 键序未规范化；`system-prompt.ts`/`dynamic-tool-menu.ts`/`mcp-tool-search.ts` 用 `localeCompare`，而 `mcp-catalog.ts` 用 `.sort()`。
