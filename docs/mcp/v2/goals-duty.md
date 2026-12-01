# mcp 模块 goals-duty.md（v2）

> 本文档定义 `mcp` 模块 v2 目标态的设计目标、职责与非职责边界。v1 历史版本见 [../goals-duty.md](../goals-duty.md)，改造执行计划见 [02-optimization-plan-and-change-scope.md](../../problem-lists/2026-11-30-mcp-sdk-v2-and-core-decoupling/improve-1/02-optimization-plan-and-change-scope.md)。

---

## 一、Design Goals（设计目标）

### 1. 提供与最新标准同步且向下兼容的 MCP 客户端实现

基于官方 `@modelcontextprotocol/client@^2.4.0`，支持 **MCP `2026-07-28`（Modern Era）** 与 **`2025-11-25` 及更早协议（Legacy Era）** 的双纪元自动协商，并收口传输层为 `stdio` 与 `Streamable HTTP`（移除废弃的 `sse`）。

### 2. 建立“准拆包”的纯协议底座边界

将 `src/mcp/core/` 收敛为零业务反向依赖的纯客户端与连接管理底座：不引用 `ToolScheduler`、磁盘配置加载器、路径解析或代理实现，全部通过窄接口从外层注入。当前保持在 `ohbaby-agent` 内零额外发包开销，未来出现多宿主复用需求时可直接平移为独立的 `ohbaby-mcp` 包。

### 3. 动态扩展工具能力并无缝接入统一调度

将发现的 MCP 工具转换并准入为 `ohbaby-agent` 的 `Tool` 接口，按 `trust` 与 `annotations.readOnlyHint` 映射为通用 `category` 和 `requireExplicitApproval`，与内置工具走统一的权限、并发与取消调度路径。

### 4. 渐进披露、安全防注入与 Prompt Cache 友好

通过 `services/reminder/mcp-catalog.ts` 的尾部 `<system-reminder>` 公告未加载工具名，配合 `select_tools`（精确加载 + BM25 检索）和历史重建机制，在不污染静态系统提示词前缀、不泄露原始第三方描述或 `instructions` 的前提下支持大规模 MCP 工具接入。

### 5. 多工作区隔离与失败隔离

每个工作区拥有独立的 MCP 管理器实例与客户端集合，懒加载初始化，单个服务端连接或发现失败不影响其他服务端和内置工具。

---

## 二、Duties（职责）

### 1. 双纪元连接与传输管理（`core/`）

- 按已验证配置创建 `stdio` 或 `Streamable HTTP` 传输实例（通过注入函数组装子进程代理环境）。
- 执行双纪元协商（默认 `auto`，支持显式 `2026-07-28` 或 `legacy`），记录协商出的 `protocolEra`、`protocolVersion`、`capabilities`、`serverInfo` 与 `instructions`。
- 统一承接工具变更通知（Modern Era 走 `subscriptions/listen`，Legacy Era 走 `notifications/tools/list_changed`），失效本地缓存并向上广播变更。
- 维护连接状态（`connected`、`failed`、`disconnected`、`disabled`）、多服务端并发连接与错误隔离、配置版本变更下的串行失效与重连、插件服务端合并（手动配置优先于插件）。

### 2. 工具发现、过滤与适配（`core/` + `integration/`）

- 不带 `cursor` 调用 SDK 的列表方法，由 SDK 自动拉完全部页（默认上限 64 页），拿到完整的工具、资源与 Prompt 列表；工具列表固定用 `cacheMode: "refresh"`：每次真拉并写回 SDK 缓存，让 `callTool` 的 `outputSchema` 校验持续生效。
- 按 `includeTools` / `excludeTools` 过滤工具，生成碰撞无关的长度前缀本地名称 `mcp_s{len}_{enc}_t{len}_{enc}`。
- 转发 `callTool` 请求（透传 `timeout` 与 `AbortSignal`），将内容块和 `structuredContent` 转换为标准 `ToolExecutionResult`，将 `isError: true` 转为带非枚举 `metadata` 的 `McpToolExecutionError`。

### 3. 安全准入、渐进披露与资源/Prompt 访问（`integration/` + `system-prompt.ts`）

- 通过 `admitMcpTools()` 校验工具名、描述长度、Schema 合法性/深度/大小，并对描述和 Schema 执行 `scanPromptLikeContent()` 防注入扫描；通过后将模型可见 `description` 替换为固定安全占位文案。
- 使用准入前原始描述构建只读内存 BM25 索引（`McpToolSearch`），通过 `select_tools` 提供只读搜索（仅返回 `{ name, score }`）与显式加载，并从会话历史重建已加载工具集。
- 通过 `generateMcpToolMenuPrompt()` 生成 `<mcp_tool_catalog>` 片段，供 `services/reminder/mcp-catalog.ts` 作为锚定 `<system-reminder>` 注入尾部上下文。
- 提供 `mcp_resource` 与 `mcp_prompt` 两个固定只读访问工具（均强制 `requireExplicitApproval: true`）。

---

## 三、Non-Duties（非职责）

1. **不支持已废弃的旧 HTTP+SSE（`type: "sse"`）传输**：v2 彻底移除 `SSEClientTransport`；对历史配置中残留的 `type: "sse"` 采用逐条隔离（不拖死同文件或其他工作区 MCP、保留项目同名覆盖、不锁死全局设置 API），仅该条标 `failed` 或 `disabled` 并提示更换为服务商提供的 Streamable HTTP 地址。
2. **不注入 `metadata.instructions` 到上下文**：`McpClient` 仅读取并保存该字段用于诊断或未来扩展，不拼入静态系统提示词，也不自动注入 `<system-reminder>`。
3. **不在 `core/` 内读写配置文件或硬编码宿主路径**：配置读取、校验、脱敏与原子写回归 `config/mcp`；路径与代理快照解析由外层装配注入。
4. **不负责工具权限审批与并发调度执行**：只负责映射 `category` 与 `requireExplicitApproval`，实际策略判定、审批交互与并发控制由 `tool-scheduler` / `policy` / `permission` 负责。
5. **不负责 OAuth 2.1 动态授权与 Elicitation（MRTR）交互**：v2 仍仅支持静态 `headers`；OAuth 与用户弹窗提问留待后续独立议题。
6. **不负责跨源统一发现**：Builtin、MCP、Skill 保持三轨分治，MCP 检索索引不混入 Builtin 或 Skill。

---

## 四、与其他模块的关系

| 模块 | 关系 | 依赖方向与说明 |
| --- | --- | --- |
| `@modelcontextprotocol/client` | 依赖 | 仅 `src/mcp/core/transport.ts` 与 `src/mcp/core/client.ts` 直接引入 |
| `config/mcp` | 装配层注入 | `src/mcp/defaults.ts` 将 `loadMcpConfigWithOrigins` 注入 `McpManager`（经 `src/mcp/index.ts` 导出）；`src/mcp/core/` 不直接 import `config/mcp/loaders.ts` |
| `utils/network-proxy` | 装配层注入 | `src/mcp/defaults.ts` 将 `mergeChildProxyEnvironment` 注入 `createTransport`（经 `src/mcp/index.ts` 导出）；`src/mcp/core/` 不直接 import 代理模块 |
| `core/tool-scheduler` | `integration/` 依赖 | `integration/` 负责产出 `Tool`、准入与 `select_tools`；`core/` 不依赖 `tool-scheduler` |
| `services/reminder` | 消费 `mcp` | `services/reminder/mcp-catalog.ts` 调用 `generateMcpToolMenuPrompt()`，在对话尾部以 `<system-reminder>` 注入 |
| `adapters/ui-runtime` | 编排消费 `mcp` | `composition.ts` 持有 `McpManager`、`McpToolMenu`，执行串行 latest-wins 刷新与 `accessGuard` 拦截 |
| `ohbaby-server` | 生命周期调用 | 仅在守护进程退出时调用 `McpManager.disposeAll()` |
