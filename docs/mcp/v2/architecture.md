# mcp 模块 architecture.md（v2）

> 本文档描述 `mcp` 模块 v2 目标态的内部架构、依赖方向、双纪元协商策略与运行时集成。v1 历史架构见 [../architecture.md](../architecture.md)，改造执行计划见 [02-optimization-plan-and-change-scope.md](../../problem-lists/2026-11-30-mcp-sdk-v2-and-core-decoupling/improve-1/02-optimization-plan-and-change-scope.md)。

---

## 一、Architecture Overview（架构概览）

`ohbaby-agent` 作为 MCP Host，在每个工作区维护一个 `McpManager`，其下为每个已启用 MCP Server 维护一个 `McpClient`。v2 将模块明确划分为**三层、单向依赖**：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  上层消费者：adapters/ui-runtime/composition.ts、services/reminder/     │
│  ohbaby-server/runtime/daemon/main.ts                                   │
└────────────────────────────────────┬────────────────────────────────────┘
                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  装配与集成层（了解 ohbaby-agent 业务）                                  │
│  ├── src/mcp/defaults.ts & index.ts（默认装配、唯一单例池与兼容导出）    │
│  ├── src/mcp/system-prompt.ts（<mcp_tool_catalog> 片段）                 │
│  └── src/mcp/integration/                                               │
│      ├── tool-adapter.ts         # McpToolDefinition -> Tool            │
│      ├── dynamic-tool-menu.ts    # 准入扫描、select_tools、历史重建       │
│      ├── mcp-tool-search.ts      # 本地 BM25 语料与检索                  │
│      └── resource-prompt-tools.ts # mcp_resource / mcp_prompt           │
└────────────────────────────────────┬────────────────────────────────────┘
                                     │ 依赖注入：resolveEnv / clientInfo /
                                     │          loadConfig / adaptTool
                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  纯协议与连接底座：src/mcp/core/（零 ../ 与零业务依赖，受单测守卫保护）  │
│  ├── types.ts      # 纯协议、传输、客户端与连接管理器契约                  │
│  ├── errors.ts     # 纯领域错误类（外层 errors.ts 保留 re-export）        │
│  ├── transport.ts  # stdio + Streamable HTTP 工厂                        │
│  ├── client.ts     # 封装 @modelcontextprotocol/client@^2.4.0（双纪元）   │
│  └── manager.ts    # 纯多连接实例类（不含全局路径静态池）                 │
└────────────────────────────────────┬────────────────────────────────────┘
                                     ▼
                  @modelcontextprotocol/client@^2.4.0
```

### 目录布局

```text
packages/ohbaby-agent/src/mcp/
├── index.ts                      # 公开入口：导出 defaults.ts 绑定后的默认类与全部类型
├── defaults.ts                   # 默认依赖装配与唯一工作区/全局静态实例注册表
├── errors.ts                     # 向后兼容 re-export ./core/errors.js
├── types.ts                      # 汇总导出 core/types.ts + Agent 集成类型（McpTool 等）
├── system-prompt.ts              # <mcp_tool_catalog> 提醒文本生成
├── core/                         # 零 ohbaby-agent 业务反向依赖（准拆包区域，零 ../ 导入）
│   ├── types.ts                  # 纯协议与连接层类型 + McpCoreServerConfig / McpCoreConfigWithOrigins / McpCoreManagerOptions<TTool>
│   ├── errors.ts                 # 纯错误类（McpConnectionError / Discovery / Execution）
│   ├── transport.ts              # stdio / Streamable HTTP transport 工厂
│   ├── client.ts                 # 单 Server 客户端：双纪元协商、列表拉取、listChanged
│   └── manager.ts                # McpManager<TTool> 多 Server 实例类（工具适配由外部注入）：懒加载、错误隔离、版本失效、插件合并
├── integration/                  # Agent 工具系统适配层
│   ├── tool-adapter.ts           # 长度前缀编码、注解分类、内容块与错误转换
│   ├── dynamic-tool-menu.ts      # 安全准入、select_tools、历史重建
│   ├── mcp-tool-search.ts        # BM25 索引
│   └── resource-prompt-tools.ts  # mcp_resource / mcp_prompt
└── __tests__/
    └── core-import-boundary.unit.test.ts  # 静态守卫：禁止 core/ 引入 ../ 或业务依赖
```

---

## 二、核心组件设计

### 2.1 `core/transport.ts`（传输工厂）

- 仅支持两类传输，彻底移除 `SSEClientTransport`：

| 配置 `type` | SDK v2 传输类 | 导入路径 | 说明 |
| --- | --- | --- | --- |
| `stdio`（可省略） | `StdioClientTransport` | `@modelcontextprotocol/client/stdio` | 本地子进程；通过注入的 `resolveEnv` 合并代理白名单与 `config.env`，绝不全量 spread `process.env` |
| `http` / `http_streamable` | `StreamableHTTPClientTransport` | `@modelcontextprotocol/client` | 远程 Streamable HTTP，透传静态 `headers` |

- `createTransport(config, options?)` 接收可选 `resolveEnv?: (env?: Record<string, string>) => Record<string, string>`。裸调 `core/transport.ts` 时仅透传 `config.env`；经 `src/mcp/index.ts` 导出的默认版本自动注入 `mergeChildProxyEnvironment`。

### 2.2 `core/client.ts`（双纪元客户端）

`McpClient` 是全仓库唯一与 `@modelcontextprotocol/client` 的 `Client` 交互的封装层，核心机制如下：

1. **双纪元协商（`versionNegotiation`）**：
   - 默认模式 `"auto"`：传入 `{ mode: "auto", probe: { timeoutMs: Math.min(5_000, Math.max(1, Math.floor(config.timeout / 2))) } }`，并在 `connect()` 外层套单一总截止时间（`deadline = performance.now() + config.timeout`），探测、握手、监听与首次工具发现共用预算。到期时停止连接和发布状态，回收子进程可能稍后完成。SDK 先发送 `server/discover` 探测 `2026-07-28`（Modern Era），遇到只支持 `initialize` 握手的存量服务端（如 `firecrawl-mcp@3.42.0`、`@playwright/mcp`）自动回退到 Legacy Era。
   - 支持配置可选 `protocol: "2026-07-28"`（映射为 `{ mode: { pin: "2026-07-28" } }`，不回退）或 `protocol: "legacy"`（映射为 `{ mode: "legacy" }`，跳过探测）。
   - **异常回退兜底**：在 `mode === "auto"` 下，仅当 HTTP 遭遇**探测阶段**超时（`SdkErrorCode.RequestTimeout` 且消息匹配 `"Version negotiation probe timed out"`，排除 `initialize` 超时）且整体超时预算未耗尽（`remaining = deadline - performance.now() > 0`）时，才关闭失败的连接，新建 `Client` 与 `StreamableHTTPClientTransport`（transport 启动后不能再次启动），以 `legacy` 模式和剩余时间 `remaining` 重试一次（仍受同一外层 `deadline` 约束）；`SdkHttpError`（如 401 / 403 / 500）、`initialize` 超时与网络连接错误一律直接报错、不重试。stdio 不写兜底：SDK 原生 `StdioClientTransport` 会另起临时进程探测，超时或进程退出都自动判为 legacy，全程仍受外层 `deadline` 约束。
2. **统一双纪元变更监听**：
   - 在构造 `new Client(clientInfo, { versionNegotiation, listChanged: { tools: { autoRefresh: false, debounceMs: 0, onChanged } } })` 时注册回调。
   - 服务端声明 `tools.listChanged` 后，Modern Era 由 SDK 建立 `subscriptions/listen` 订阅，Legacy Era 监听 `notifications/tools/list_changed`。订阅失败时 SDK 仍可能保留连接，工具列表可在重连时重新读取。收到回调时清掉 `this.tools` 并通知 `toolChangeListeners`。
3. **刷新时写回 SDK 缓存**：
   - `refreshTools()` 调用 `sdkClient.listTools(undefined, { timeout, cacheMode: "refresh" })`：每次都向服务端拉取，SDK 在刷新途中没有收到失效通知时将结果写回缓存。
   - 不带 `cursor` 时 SDK 自动拉完全部页（每页各用 `timeout`，默认最多 64 页，超出抛 `SdkError(ListPaginationExceeded)`），并且只有这条路径会写缓存。因此删除自写的 `collectPaginated` / `listParams` 循环，`listResources` / `listPrompts` 同样改为一次不带 `cursor` 的调用。
   - 不用 `bypass`：SDK 的 `callTool` 依赖缓存里的工具定义做 `outputSchema` 校验和 `Mcp-Param-*` 请求头镜像，不写缓存会让校验静默失效。
4. **元数据采集**：
   - 连接成功后记录 `capabilities`、`serverInfo`、`instructions`、`protocolEra`（`getProtocolEra()`）与 `protocolVersion`（`getNegotiatedProtocolVersion()`）。其中 `instructions` 仅保存在元数据中，不注入提示词。

### 2.3 `core/manager.ts` 与 `defaults.ts`（多服务端管理器与唯一实例池）

- `core/manager.ts` 是纯多连接实例类（泛型 `McpManager<TTool>`），负责懒加载、并发连接失败隔离、承接 `loadConfig` 返回的逐条隔离 `unsupportedServers`（登记 `failed` / `disabled` 状态、在 `mergePluginServers()` 中阻止同名插件覆盖手动旧 `sse` 条目，并通过 `getUnsupportedServerDetails()` 透出给 `/v1/settings/mcp/status`）、插件服务端合并（手动优先）、`applySettingsVersion` 串行失效与重连，以及聚合资源/Prompt 查询。连接超时可先报告失败，管理器会在重连或退出前等待旧连接清理；它不再硬编码 import `loadMcpConfigWithOrigins`、`paths/index.ts` 或 `adaptMcpTool`，也不持有耦合全局路径的静态 `instances` 池。
- `defaults.ts`（经 `src/mcp/index.ts` 导出）负责绑定 `ohbaby-agent` 默认依赖并持有唯一的工作区/全局静态实例注册表（`getInstance`、`getGlobalInstance`、`disposeAll`、`resetInstancesForTest`）。所有上层调用方（`adapters/ui-runtime/composition.ts`、`adapters/ui-inprocess.ts`、`services/settings/reader.ts`、`ohbaby-server` 等）统一经 `src/mcp/index.js` 或 `ohbaby-agent` 包入口获取，杜绝双池分裂。

### 2.4 `integration/` 与动态上下文边界（延续并修正 v1 文档漂移）

- **静态系统提示词隔离**：`core/system-prompt/assembler.ts` 不包含任何动态 MCP 信息，确保 KV Prompt Cache 前缀命中。
- **动态提醒通道**：`mcp/system-prompt.ts` 生成的 `<mcp_tool_catalog>`（最多展示 20 个未加载工具名）由 `services/reminder/mcp-catalog.ts` 经 `services/reminder/` 管线作为锚定的 `role: "user"` `<system-reminder>` 追加在对话尾部；仅在工具清单 SHA-256 变化或 compaction 后重发。
- **渐进披露与历史重建**：
  - 所有 MCP 工具经 `admitMcpTools()` 校验和防注入扫描；原始 `description` 只进入 `McpToolSearch`（BM25 内存索引），模型可见工具 `description` 统一替换为固定占位句。
  - 模型通过 `select_tools` 搜索（默认 `load: false`，只返回 `{ name, score }`）或显式加载（单次最多 8 个），已加载工具按首次加载顺序追加在 `tools[]` 尾部，并从持久化历史消息中的 `select_tools` 结果重建，跨重启与重连不丢失。

---

## 三、Architectural Constraints & Trade-offs（约束与权衡）

1. **导入方向硬约束**：`src/mcp/core/*.ts` 严格只允许引入相对路径 `./*`、Node 内置模块 `node:*` 与 `@modelcontextprotocol/client*`（零 `../` 越界），由 `core-import-boundary.unit.test.ts` 在单测中强制守卫。
2. **包边界克制（YAGNI）**：当前不在 `packages/` 下新增 `ohbaby-mcp`，避免为不到 1,000 行纯协议代码维护第 6 个发布包。满足以下任一条件时可直接平移 `src/mcp/core/` 建包：出现第二个独立运行时消费者、引入内嵌 MCP Server，或接入 OAuth 2.1 使协议层体量显著增长。
3. **淘汰 `sse` 的取舍**：移除 `SSEClientTransport` 换取 4 个工作区包契约整洁与零废弃告警；历史 `type: "sse"` 条目在加载期按单条目隔离（不拖死其他 MCP、不锁死设置 API），代价是极少数 2024 年遗留 SSE 远程端点需更换为服务商提供的 Streamable HTTP 地址或外部桥接。
