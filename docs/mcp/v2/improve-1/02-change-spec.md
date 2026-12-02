# MCP v2 改动说明（improve-1）

> 本文是全局方案在 `packages/ohbaby-agent/src/mcp/` 及关联集成层的模块投影，详见 [improve-3 02 方案](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-3/02-optimization-plan-and-change-scope.md)。

## 1. 目标改动（对应全局 `improve-3`）

1. **三个入口的图音和资源处理**（`mcp/integration/tool-adapter.ts`、`mcp/integration/resource-prompt-tools.ts`、`services/session-storage.ts`）。
   - `callTool`、`readResource`、`getPrompt` 收到结果后先看块类型和资源 MIME。跳过 `image`、`audio` 块，以及声明为 `image/*`、`audio/*` 的资源原件。即使 MIME 同时符合文本规则（如 `image/svg+xml`），也先按图像处理。应用不解码这些原件，不扣预算，不计算哈希或写文件、附件元数据。每个被跳过的块在原位置返回简短的不可查看或不可播放提示，纯图音结果也沿用此提示。正文与后续回放均不包含原件或文件路径。
   - 通过块类型和声明的 MIME 仍无法识别的资源，按普通 `blob` 处理，无需探测文件内容或递归扫描 JSON。其余 `blob` 按原顺序共用一次返回的 32 MiB 额度，单块最多 10 MiB。解码前按解码后的字节数判断，放得下才扣额度。超限块在原位置提示，后面能放下的块照常处理。`getPrompt` 的全部消息共用一份额度，保留文字的角色和顺序。
   - 文本 MIME 的 `blob` 解码为 UTF-8 正文。PDF 等其他二进制资源在预算内按原字节保存到会话的 `tool-results/` 目录，文件使用 `wx` 和 `0o600`，正文中给出实际保存路径。`resource_link` 只展示链接的名称、说明、URI 和 MIME。
   - 历史正文沿用既有回放和 HTML 导出规则，不迁移旧内联媒体。
2. **`structuredContent` 去重并入正文、停止落大对象进 SQLite `metadata`，兼容旧记录的共享投影**（`mcp/integration/tool-adapter.ts`、`core/context/`）：
   - 保留 `result.structuredContent !== undefined` 判定（不丢 `0`/`false`/`""`/`null`），逐块先比较去掉首尾空白后的完整文本和结构化值的 JSON 序列化文本。两边均不超过 512 KiB（UTF-8）才进一步比较 JSON 结构。忽略对象键序和排版，保留数组顺序、字符串内部空白。数字解析可能损失精度或比较失败时保留两份。任一边超过阈值时仅精确匹配，随后沿用 64 KiB 预览与落盘规则。未重复时追加 `Structured content:\n...` 至 `output`；同时停止将原始大对象写入 SQLite `metadata.structuredContent`（改记 `hasStructuredContent: true`），成功与失败都复用共享投影。旧记录只在 metadata 中保存的独有值按相同规则展示一次，正文、转义后的字段、标签与路径合计最多 64 KiB。
3. **MCP 64 字符名封顶、根 Schema 规范化与确定性排序**（新增 `mcp/core/ordering.ts`，修改 `mcp/core/manager.ts`、`mcp/integration/{tool-adapter,dynamic-tool-menu,mcp-tool-search}.ts`、`mcp/system-prompt.ts`、`services/reminder/mcp-catalog.ts`）：
   - MCP 名称限长 64 字符。短名原样使用，长名按旧完整编码取前 51 个字符，加下划线和该完整编码的 SHA-256 前 12 位十六进制字符。注册、恢复历史和回放共用这条规则，`callTool` 使用服务端原名。
   - `mcp/core/ordering.ts` 保持零 `../` 导入，提供 locale 无关的 `compareCodeUnits()` 与 `canonicalizeJsonSchema()`（递归按码点排键、用 `Object.defineProperty` 安全处理 `"__proto__"`、跳过 `undefined`、保留数组顺序、内置最大深度 64 保护与祖先路径 `Set` 防环兼容 DAG）。保留所有 Schema 关键字及其含义。
   - `McpManager.getAllTools()` 按 `(serverName, toolName)` 码点升序返回；`admitMcpToolUnchecked()` 在安全扫描前先规范化 `inputSchema`；`createSelectToolsTool()` 改用调度器原生 per-scope `write` 锁（当 `Array.isArray(params.tools) || params.load === true` 时加写锁按批序串行，其余纯查询含省略 `load` 均返回 `[]`、零侵入 `lifecycle.ts`）；catalog 与 BM25 破平统一用 `compareCodeUnits()`。
   - `transformMcpResult()` 升级为 `async`，同步更新 `client.integration.test.ts:125-128`、`tool-adapter.unit.test.ts`（4 处）与 `resource-prompt-tools.unit.test.ts:65-87`。

## 2. 改完后需同步的权威文档

- [../dfd-interface.md](../dfd-interface.md)（`#L81,L87,L111`）：更新「原始 `inputSchema`」为「仅稳定对象键序的 `inputSchema`」，补充 64 字符名封顶、`getAllTools` 码点序与 图音跳过、其他资源的解码预算与结构化结果去重规则。
- [../architecture.md](../architecture.md)（`#L101,L107,L110`）与 [../data-model.md](../data-model.md)（`#L142-L151`）：补充三个入口的资源处理规则及 `select_tools` 在同一 scope 内的写入顺序。
- [../test.md](../test.md)：更新 `structuredContent` 验证口径为新结果正文与旧记录共享投影并纳入 64 字符名与排序确定性测试。
