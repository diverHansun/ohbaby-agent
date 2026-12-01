# mcp 模块 dfd-interface.md（v2）

> 本文档描述 `mcp` 模块 v2 目标态的数据流、对外契约与依赖注入边界。v1 历史版本见 [../dfd-interface.md](../dfd-interface.md)，改造执行计划见 [02-optimization-plan-and-change-scope.md](../../problem-lists/2026-11-30-mcp-sdk-v2-and-core-decoupling/improve-1/02-optimization-plan-and-change-scope.md)。

---

## 一、核心数据流

### 1.1 双纪元连接与工具发现流

```text
McpManager.ensureInitialized()
  │
  ├─ 注入的 loadConfig(workspaceId)
  │    ├─ 读取 ~/.ohbaby/mcp/settings.json 与 <project>/.ohbaby/mcp/settings.json 原始条目并先合并
  │    └─ 逐条校验：合法条目入 mcpServers；废弃旧 sse 条目入 unsupportedServers（disabled 或 failed + 路径/条目名/迁移指引）
  ├─ 登记 unsupportedServers 状态（disabled / failed 并触发 onError，通过 getUnsupportedServerDetails() 提供 供 /v1/settings/mcp/status 展示）
  ├─ mergePluginServers()（手动 mcpServers 与 unsupportedServers 均占手动优先级，防止插件覆盖手动配置）
  │
  └─ 每个已启用 Server 并行执行 McpClient.connect()
       ├─ 构造 transport：
       │    ├─ stdio -> StdioClientTransport（注入 resolveEnv 合并代理白名单）
       │    └─ http / http_streamable -> StreamableHTTPClientTransport
       ├─ 构造 SDK v2 Client：
       │    ├─ clientInfo（外层注入）
       │    ├─ versionNegotiation:
       │    │    ├─ "auto"（默认）-> { mode: "auto", probe: { timeoutMs: min(5000, max(1, floor(timeout / 2))) } }
       │    │    ├─ "2026-07-28"  -> { mode: { pin: "2026-07-28" } }
       │    │    └─ "legacy"      -> { mode: "legacy" }
       │    └─ listChanged.tools: { autoRefresh: false, debounceMs: 0, onChanged }
       ├─ 外层单一总截止时间 deadline = now + timeout 包裹整次 connect()
       │    ├─ sdkClient.connect(transport, { timeout: remaining })
       │    ├─ [auto 兜底，仅 HTTP] 探测阶段 RequestTimeout 且 remaining > 0（排除 initialize 超时）
       │    │    -> 关闭旧连接 -> 新建 Client + StreamableHTTPClientTransport，只给剩余时间，用 legacy 模式重试一次
       │    └─ stdio 不兜底：SDK 原生探测失败时自动判 legacy（同样受外层 deadline 约束）
       ├─ 读取 metadata（capabilities / serverInfo / instructions / protocolEra / protocolVersion）
       └─ refreshTools()（不带 cursor 调用，由 SDK 拉全部页；显式 cacheMode: "refresh"）
```

### 1.2 双纪元动态变更刷新流

```text
Modern Era (2026-07-28): subscriptions/listen 推送 toolsListChanged
Legacy Era (<=2025-11-25): notifications/tools/list_changed 通知
  │
  ▼  SDK v2 Client listChanged.tools.onChanged 统一派发
McpClient
  ├─ 清空 this.tools 缓存
  └─ 通知 toolChangeListeners(serverName)
  │
  ▼
McpManager
  ├─ generation += 1，清空适配工具缓存
  └─ 广播 onChange()
  │
  ▼
adapters/ui-runtime/composition.ts
  ├─ 单一串行/合并 refresh（revision latest-wins）
  ├─ 重新拉取工具（listTools 固定 cacheMode: "refresh"）
  ├─ admitMcpTools() 安全准入
  └─ 原子更新 toolsByName、McpToolMenu 与 McpToolSearch 语料
```

### 1.3 上下文公告、渐进披露与工具执行流

```text
[每轮上下文准备 — 不触碰静态 System Prompt]
services/reminder/mcp-catalog.ts
  ├─ 计算未加载的 admitted MCP 工具名（selectableNames - loadedNames）
  ├─ 仅在清单 SHA-256 变化或 compaction 后触发
  └─ generateMcpToolMenuPrompt()（最多列 20 个名称，无 description、无 instructions）
       └─ 作为锚定 role:"user" <system-reminder> 追加到消息尾部

[模型按需发现与加载]
LLM 调用 select_tools:
  ├─ { query, limit?, load: false } -> 本地 BM25 检索（语料含准入前原始 description）
  │                                    仅返回 [{ name, score }]
  ├─ { query, limit?, load: true }  -> 按排名加载候选（单次最多 8 个）
  └─ { tools: [exact names] }       -> 精确加载（单次最多 8 个）
       └─ 结果写入历史 tool part；后续轮次/重启/压缩从历史重建 loaded 集
            └─ 已加载工具按首次加载顺序追加到 tools[] 尾部（固定占位描述 + 原始 inputSchema）

[工具调用执行]
LLM 调用 mcp_s{len}_{enc}_t{len}_{enc}
  └─ ToolScheduler（accessGuard 确认已加载 + 统一并发/审批）
       └─ McpTool.execute() -> McpClient.callTool(req, { timeout, signal })
            └─ transformMcpResult() -> ToolExecutionResult（isError -> McpToolExecutionError）
```

### 1.4 资源与 Prompt 只读流

保持 v1 机制不变：模型通过 `mcp_resource` 和 `mcp_prompt` 两个固定只读工具（强制 `requireExplicitApproval: true`）经 `McpManager` → `McpClient` 调用 `resources/list`、`resources/read`、`prompts/list`、`prompts/get`。

---

## 二、对外与注入接口契约

### 2.1 `src/mcp/core/` 纯底座接口

- `createTransport(config: McpCoreServerConfig, options?: McpTransportOptions): McpTransport`
- `class McpClient implements McpClientLike`
  - `connect(): Promise<void>`
  - `listTools(): Promise<readonly McpToolDefinition[]>`
  - `callTool(request, options?): Promise<McpCallToolResult>`
  - `listResources()` / `readResource(uri)` / `listPrompts()` / `getPrompt(name, args?)`
  - `getStatus(): McpClientStatus`
  - `getServerMetadata(): McpServerMetadata`
  - `onToolsChanged(listener): () => void`
  - `disconnect(): Promise<void>`
- `class McpManager<TTool>`（位于 `core/manager.ts`，纯实例类）
  - 接收 `McpCoreManagerOptions<TTool>`（`loadConfig`、`adaptTool` 必填，`createClient`、`onError` 可选）注入；`getAllTools()` 返回 `readonly TTool[]`。`defaults.ts` 绑定成 `McpManager<McpTool>` 后对外导出，不再直接绑定磁盘路径、全局静态实例池或 `ToolScheduler` 适配器。
  - 保留既有实例方法：`getAllTools()`、`executeTool()`、`getStatus()`、`getServerDetails()`、`listResources()`、`readResource()`、`listPrompts()`、`getPrompt()`、`applySettingsVersion()`、`reload()`、`registerPluginServers()`、`deregisterPlugin()`、`onChange()`、`dispose()`。
  - 工作区/全局静态实例注册表方法（`getInstance()`、`getGlobalInstance()`、`disposeAll()`、`resetInstancesForTest()`）统一由 `src/mcp/defaults.ts` 持有并经 `src/mcp/index.ts` 随默认 `McpManager` 导出。

### 2.2 `src/mcp/defaults.ts` 与 `src/mcp/index.ts` 默认装配契约

`src/mcp/defaults.ts`（由 `src/mcp/index.ts` 对外导出）作为 `ohbaby-agent` 内部的默认装配层，绑定以下宿主默认实现并持有唯一静态实例池：

| 注入项 | `ohbaby-agent` 默认实现 | `core/` 裸调用默认行为 |
| --- | --- | --- |
| `resolveEnv` | `mergeChildProxyEnvironment({}, config.env)` | 仅过滤 `config.env` 非 `undefined` 项（不 spread `process.env`） |
| `clientInfo` | `{ name: "ohbaby-agent", version: getAgentPackageVersion() }` | `{ name: "ohbaby-mcp", version: "0.0.0" }` |
| `loadConfig` | `loadMcpConfigWithOrigins` + `isDefaultDirectory` / `resolveOhbabyHome` | 由调用方显式传入（未传时直接报错） |
| `adaptTool` | `adaptMcpTool`（来自 `integration/tool-adapter.ts`） | 由调用方显式传入 |

---

## 三、错误处理与子进程代理环境契约

1. **老 `sse` 配置错误（逐条隔离）**：运行时加载先合并全局与项目原始条目再逐条校验，旧 `type: "sse"` 条目不进入 `core/transport.ts`——已禁用条目归为 `disabled`，启用条目仅该条标 `failed` 并提示文件路径、条目名与更换服务商 Streamable HTTP 地址，不影响其他正常服务器；全局设置 `writer.ts` 与 `settings-errors.ts` 保证旧条目可被 `PUT` 覆盖或 `DELETE` 删除，且提交 `transport: "sse"` 时保留清晰迁移文案。
2. **连接失败清理**：`McpClient.connect()` 任何阶段（构造、探测、重试、首次 `listTools`）失败时，必须先尝试关闭已创建的 SDK 客户端与传输实例，再更新状态为 `failed` 并抛出 `McpConnectionError` / `McpToolDiscoveryError`。
3. **子进程代理环境契约**：完全继承既有契约（见 [../dfd-interface.md#stdio-启动环境与失败边界](../dfd-interface.md#stdio-启动环境与失败边界)）——`stdio` 每次启动或重连通过注入的 `resolveEnv` 读取最新代理快照，仅传递代理白名单和显式 `config.env`，绝不全量继承父进程环境变量或敏感 secret。
